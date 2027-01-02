import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { DEFAULT_TEXT_GENERATION_REASONING_EFFORT } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import {
  defaultTextGenerationModel,
  fallbackTextGenerationModelSelection,
} from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SensitiveAccountPolicy from "../provider/SensitiveAccountPolicy.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { resolveCodexTextGenerationModel } from "./CodexTextGeneration.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

/** Without a picked effort these write at the helper text default, not at the model's own. */
const HELPER_EFFORT_DRIVERS: ReadonlySet<string> = new Set(["codex", "muse"]);

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const sensitiveAccounts = yield* SensitiveAccountPolicy.SensitiveAccountPolicy;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  /** `selection` without option values the user hid, which the generators' own catalogs still list. */
  const effectiveSelection = Effect.fn("TextGeneration.effectiveSelection")(function* (
    selection: ModelSelection,
    snapshot: ServerProvider | undefined,
    cwd: string,
  ): Effect.fn.Return<ModelSelection> {
    if (Option.isNone(providerRegistry)) return selection;
    const driver = snapshot?.driver;
    const customModels =
      driver === "codex"
        ? yield* serverSettings.getSettings.pipe(
            Effect.map(
              (settings) =>
                (
                  settings.providerInstances[selection.instanceId]?.config as
                    | { readonly customModels?: unknown }
                    | undefined
                )?.customModels,
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    const codexTarget =
      snapshot?.driver === "codex"
        ? resolveCodexTextGenerationModel({
            models: snapshot.models,
            customModels,
            requestedModel: selection.model,
          })
        : undefined;
    // Codex drops options chosen for an unavailable slug and falls back to the helper effort.
    const targetSelection =
      codexTarget === undefined || codexTarget.model === selection.model
        ? selection
        : codexTarget.fellBack
          ? { instanceId: selection.instanceId, model: codexTarget.model }
          : { ...selection, model: codexTarget.model };
    const stated =
      driver !== undefined &&
      HELPER_EFFORT_DRIVERS.has(driver) &&
      getModelSelectionStringOptionValue(targetSelection, "reasoningEffort") === undefined
        ? {
            ...targetSelection,
            options: [
              ...(targetSelection.options ?? []),
              { id: "reasoningEffort", value: DEFAULT_TEXT_GENERATION_REASONING_EFFORT },
            ],
          }
        : targetSelection;
    const effective = yield* providerRegistry.value.resolveEffectiveModelSelection({
      selection: stated,
      cwd,
    });
    return effective === stated ? selection : effective;
  });
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    cwd: string,
    threadId: ThreadId | undefined,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const [pathLock, threadLock] = yield* Effect.all([
      sensitiveAccounts.lockForPath(cwd),
      threadId === undefined
        ? Effect.succeed<SensitiveAccountPolicy.SensitiveAccountLock>(new Set())
        : sensitiveAccounts.lockForThread(threadId),
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Could not check which accounts this thread may use.",
            cause,
          }),
      ),
    );
    // A worktree shared by several threads cannot widen the caller's lock.
    const lock =
      threadLock.size === 0
        ? pathLock
        : pathLock.size === 0
          ? threadLock
          : new Set([...threadLock].filter((id) => pathLock.has(id)));
    if (threadLock.size > 0 && lock.size === 0) {
      return yield* new TextGenerationError({
        operation,
        detail: "No account is allowed to generate text for both this thread and its worktree.",
      });
    }
    // Without a lock, a thread on a self text generation instance (a local model, say) has its
    // helper text written there too, the same way a lock would keep it, but only while it runs there.
    const own =
      lock.size > 0
        ? lock
        : yield* (
            threadId === undefined
              ? sensitiveAccounts.textGenerationForPath(cwd)
              : sensitiveAccounts.textGenerationForThread(threadId)
          ).pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Could not check which instance writes this thread's text.",
                  cause,
                }),
            ),
          );
    const restricted = own.size > 0;
    // A text generator is a model API outside every account, so a locked thread never uses one.
    const textGenerator = restricted
      ? undefined
      : yield* textGenerators.runner(selection.instanceId);
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const allowed = SensitiveAccountPolicy.lockedSelection(own, selection, snapshots, (provider) =>
      defaultTextGenerationModel(provider.driver),
    );
    if (allowed === null) {
      return yield* new TextGenerationError({
        operation,
        detail:
          lock.size > 0
            ? `This thread can only run on ${[...lock].join(", ")}, which is not available.`
            : `This thread's text is written on ${[...own].join(", ")}, which is not available.`,
      });
    }
    selection = allowed;
    const rejectedId = selection.instanceId;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance
                ? instanceId === rejected.instanceId && model !== rejected.model
                : instanceId !== rejected.instanceId) &&
              (!restricted || own.has(instanceId)) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex, Claude or Grok Build as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    const runsOn = yield* effectiveSelection(
      selection,
      snapshots.find((provider) => provider.instanceId === selection.instanceId),
      cwd,
    );
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, runsOn)),
      ),
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.cwd,
        input.threadId,
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.cwd,
        input.threadId,
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.cwd,
        input.threadId,
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, modelSelection })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.cwd,
        undefined,
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.cwd,
        undefined,
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.cwd,
        input.threadId,
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
