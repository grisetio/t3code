import {
  ACP_SESSION_MODE_OPTION_ID,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { HiddenOptionValues } from "@t3tools/contracts/settings";
import { copySorted } from "./Array.ts";
import { normalizeModelSlug, REASONING_EFFORT_OPTION_IDS, serviceTierSpeed } from "./model.ts";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type HiddenValuesByOptionId = ReadonlyMap<string, ReadonlySet<string>>;
type ProviderCatalog = Pick<ServerProvider, "driver" | "models" | "workspaceSnapshots">;

const EFFORT_RANK: ReadonlyMap<string, number> = new Map(
  ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map(
    (level, rank) => [level, rank],
  ),
);
export const isKnownReasoningEffortLevel = (value: string): boolean =>
  EFFORT_RANK.has(value.trim().toLowerCase());
const effortRank = (choice: ProviderOptionChoice) => EFFORT_RANK.get(choice.id.toLowerCase());

/** An agent's own mode can skip approvals, so T3 never picks one in place of a hidden one. */
const isAgentMode = (descriptor: SelectDescriptor) =>
  descriptor.role === "mode" || descriptor.id === ACP_SESSION_MODE_OPTION_ID;

const selectDefault = (descriptor: SelectDescriptor) =>
  descriptor.currentValue ?? descriptor.options.find((choice) => choice.isDefault)?.id;

const hasAlias = (model: Pick<ServerProviderModel, "aliases">, name: string) => {
  const wanted = name.trim().toLowerCase();
  return model.aliases?.some((alias) => alias.toLowerCase() === wanted) === true;
};

/** The choice ids hidden for `model`, by option id, across every key that names it. */
export function resolveHiddenOptionValuesForModel(
  model: Pick<ServerProviderModel, "slug" | "aliases">,
  driver: string | undefined,
  hiddenOptionValues: HiddenOptionValues,
): HiddenValuesByOptionId {
  const driverKind = isProviderDriverKind(driver) ? driver : undefined;
  const hidden = new Map<string, Set<string>>();
  for (const [name, valuesByOptionId] of Object.entries(hiddenOptionValues)) {
    if (
      name !== model.slug &&
      !hasAlias(model, name) &&
      (driverKind === undefined || normalizeModelSlug(name, driverKind) !== model.slug)
    ) {
      continue;
    }
    for (const [optionId, values] of Object.entries(valuesByOptionId)) {
      for (const value of values) {
        const choiceId = value.trim();
        if (choiceId === "") continue;
        const ids = hidden.get(optionId);
        if (ids) ids.add(choiceId);
        else hidden.set(optionId, new Set([choiceId]));
      }
    }
  }
  return hidden;
}

/** The choice that stands in for a hidden default: the strongest effort left, else the nearest one. */
function fallbackChoice(
  descriptor: SelectDescriptor,
  candidates: ReadonlyArray<ProviderOptionChoice>,
  hidden: ReadonlySet<string>,
): ProviderOptionChoice | undefined {
  if (
    descriptor.role === "reasoning" ||
    REASONING_EFFORT_OPTION_IDS.includes(descriptor.id) ||
    candidates.every((choice) => effortRank(choice) !== undefined)
  ) {
    return candidates.reduce((best, choice) =>
      (effortRank(choice) ?? -1) > (effortRank(best) ?? -1) ? choice : best,
    );
  }
  const { options, currentValue } = descriptor;
  const hiddenDefault = options.findIndex((choice) => choice.isDefault && hidden.has(choice.id));
  const anchor =
    hiddenDefault === -1
      ? options.findIndex((choice) => choice.id === currentValue)
      : hiddenDefault;
  return (
    candidates.findLast((choice) => options.indexOf(choice) < anchor) ??
    candidates.find((choice) => options.indexOf(choice) > anchor)
  );
}

function filterSelectDescriptor(
  descriptor: SelectDescriptor,
  hidden: ReadonlySet<string>,
): SelectDescriptor {
  const { currentValue } = descriptor;
  const hidesCurrentValue = currentValue !== undefined && hidden.has(currentValue);
  const remaining = descriptor.options.filter((choice) => !hidden.has(choice.id));
  if (remaining.length === descriptor.options.length && !hidesCurrentValue) return descriptor;
  const isSelectable = (choice: ProviderOptionChoice) =>
    !descriptor.promptInjectedValues?.includes(choice.id);
  const selectable = remaining.filter(isSelectable);
  // A control with nothing left to pick would break its model, so such a rule does nothing.
  if (
    remaining.length === 0 ||
    (selectable.length === 0 && descriptor.options.some(isSelectable))
  ) {
    return descriptor;
  }
  const { currentValue: _currentValue, ...rest } = descriptor;
  const filtered = {
    ...rest,
    ...(descriptor.promptInjectedValues === undefined
      ? {}
      : {
          promptInjectedValues: descriptor.promptInjectedValues.filter(
            (value) => !hidden.has(value),
          ),
        }),
  };
  if (isAgentMode(descriptor)) {
    return {
      ...filtered,
      options: remaining,
      ...(currentValue === undefined || hidesCurrentValue ? {} : { currentValue }),
    };
  }
  const fallback = fallbackChoice(
    descriptor,
    selectable.length > 0 ? selectable : remaining,
    hidden,
  );
  const losesDefault =
    descriptor.options.some((choice) => choice.isDefault) &&
    !remaining.some((choice) => choice.isDefault);
  const options = losesDefault
    ? remaining.map((choice) => (choice === fallback ? { ...choice, isDefault: true } : choice))
    : remaining;
  const nextValue = hidesCurrentValue
    ? (options.find((choice) => choice.isDefault) ?? fallback)?.id
    : currentValue;
  return { ...filtered, options, ...(nextValue === undefined ? {} : { currentValue: nextValue }) };
}

/** Removes hidden choices from select descriptors. Returns `descriptors` itself when none apply. */
export function filterOptionDescriptorsHiddenValues(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  hiddenByOptionId: HiddenValuesByOptionId,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (hiddenByOptionId.size === 0) return descriptors;
  let changed = false;
  const filtered = descriptors.map((descriptor) => {
    const hidden = hiddenByOptionId.get(descriptor.id);
    if (descriptor.type !== "select" || hidden === undefined || hidden.size === 0) {
      return descriptor;
    }
    const next = filterSelectDescriptor(descriptor, hidden);
    if (next !== descriptor) changed = true;
    return next;
  });
  return changed ? filtered : descriptors;
}

function filterModels(
  models: ReadonlyArray<ServerProviderModel>,
  driver: string,
  hiddenOptionValues: HiddenOptionValues,
): ReadonlyArray<ServerProviderModel> {
  let changed = false;
  const filtered = models.map((model) => {
    const descriptors = model.capabilities?.optionDescriptors;
    if (!model.capabilities || descriptors === undefined) return model;
    const optionDescriptors = filterOptionDescriptorsHiddenValues(
      descriptors,
      resolveHiddenOptionValuesForModel(model, driver, hiddenOptionValues),
    );
    if (optionDescriptors === descriptors) return model;
    changed = true;
    return { ...model, capabilities: { ...model.capabilities, optionDescriptors } };
  });
  return changed ? filtered : models;
}

/** What clients and agents may see of `provider`. Returns `provider` itself when no rule applies. */
export function filterProviderHiddenOptionValues<Provider extends ProviderCatalog>(
  provider: Provider,
  hiddenOptionValues: HiddenOptionValues | undefined,
): Provider {
  if (hiddenOptionValues === undefined || Object.keys(hiddenOptionValues).length === 0) {
    return provider;
  }
  const models = filterModels(provider.models, provider.driver, hiddenOptionValues);
  let snapshotsChanged = false;
  const workspaceSnapshots = provider.workspaceSnapshots?.map((snapshot) => {
    if (snapshot.models === undefined) return snapshot;
    const snapshotModels = filterModels(snapshot.models, provider.driver, hiddenOptionValues);
    if (snapshotModels === snapshot.models) return snapshot;
    snapshotsChanged = true;
    return { ...snapshot, models: snapshotModels };
  });
  return models === provider.models && !snapshotsChanged
    ? provider
    : { ...provider, models, ...(snapshotsChanged ? { workspaceSnapshots } : {}) };
}

interface SelectedModel {
  readonly model: ServerProviderModel;
  /** Antigravity 1.3 ids end in the thinking level, such as `gemini-3.8-flash-high`. */
  readonly level?: { readonly optionId: string; readonly value: string };
}

function findSelectedModel(
  models: ReadonlyArray<ServerProviderModel>,
  driver: string,
  name: string,
): SelectedModel | undefined {
  const normalized = isProviderDriverKind(driver) ? normalizeModelSlug(name, driver) : null;
  const model =
    models.find((candidate) => candidate.slug === name) ??
    models.find((candidate) => hasAlias(candidate, name)) ??
    models.find((candidate) => candidate.slug === normalized);
  if (model) return { model };
  if (driver !== "antigravity") return undefined;
  return copySorted(
    models.filter((family) => name.startsWith(`${family.slug}-`)),
    (left, right) => right.slug.length - left.slug.length,
  ).flatMap((family): ReadonlyArray<SelectedModel> => {
    const value = name.slice(family.slug.length + 1);
    const thinking = family.capabilities?.optionDescriptors?.find(
      (descriptor) =>
        descriptor.type === "select" &&
        descriptor.role === "reasoning" &&
        descriptor.options.some((choice) => choice.id === value),
    );
    return thinking === undefined
      ? []
      : [{ model: family, level: { optionId: thinking.id, value } }];
  })[0];
}

const isLegacyFastMode = ({ id, value }: ProviderOptionSelection) =>
  id === "fastMode" && value === true;

/** The listed choice a saved option runs as, including the ids older selections hold. */
function statedValue(
  descriptor: SelectDescriptor,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  options: ReadonlyArray<ProviderOptionSelection>,
): ProviderOptionSelection["value"] | undefined {
  const value =
    options.find((option) => option.id === descriptor.id)?.value ??
    (descriptor.id === "serviceTier" && options.some(isLegacyFastMode) ? "fast" : undefined);
  if (descriptor.options.some((choice) => choice.id === value)) return value;
  if (descriptor.id === "serviceTier" && (value === "fast" || value === "priority")) {
    return descriptor.options.find((choice) => serviceTierSpeed(choice) === "fast")?.id ?? value;
  }
  if (
    descriptor.id === "effort" &&
    value === "ultracode" &&
    descriptors.some(({ id, type }) => id === "ultracode" && type === "boolean")
  ) {
    return "xhigh";
  }
  return value;
}

/** Sets or drops one option in place, with the older ids that would still select the hidden value. */
function replaceOption(
  options: ReadonlyArray<ProviderOptionSelection>,
  id: string,
  value: ProviderOptionSelection["value"] | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const names = (option: ProviderOptionSelection) =>
    option.id === id || (id === "serviceTier" && isLegacyFastMode(option));
  const index = options.findIndex(names);
  const replaced = options.filter((option) => !names(option));
  if (value !== undefined) {
    replaced.splice(index === -1 ? replaced.length : index, 0, { id, value });
  }
  return replaced;
}

/**
 * What `selection` may run with once hidden values are gone. Adapters fill an omitted option from
 * their own unfiltered catalog, so a hidden native default is replaced by name. Returns
 * `selection` itself when nothing it would run with is hidden.
 */
export function resolveEffectiveModelSelectionForHiddenOptions(input: {
  readonly selection: ModelSelection;
  /** The unfiltered provider; the filtered one no longer shows which default was hidden. */
  readonly rawProvider: ProviderCatalog;
  readonly hiddenOptionValues: HiddenOptionValues | undefined;
  readonly cwd?: string | null | undefined;
}): ModelSelection {
  const { selection, rawProvider, hiddenOptionValues, cwd } = input;
  if (hiddenOptionValues === undefined || Object.keys(hiddenOptionValues).length === 0) {
    return selection;
  }
  const workspaceModels = rawProvider.workspaceSnapshots?.find(
    (snapshot) => snapshot.cwd === cwd,
  )?.models;
  const selected =
    (workspaceModels && findSelectedModel(workspaceModels, rawProvider.driver, selection.model)) ??
    findSelectedModel(rawProvider.models, rawProvider.driver, selection.model);
  const descriptors = selected?.model.capabilities?.optionDescriptors;
  if (selected === undefined || descriptors === undefined) return selection;
  const hiddenByOptionId = resolveHiddenOptionValuesForModel(
    selected.model,
    rawProvider.driver,
    hiddenOptionValues,
  );
  const filtered = filterOptionDescriptorsHiddenValues(descriptors, hiddenByOptionId);
  if (filtered === descriptors) return selection;

  const savedOptions = selection.options ?? [];
  let options = savedOptions;
  let model = selection.model;
  for (const [index, raw] of descriptors.entries()) {
    const offered = filtered[index];
    if (offered === raw || raw.type !== "select" || offered?.type !== "select") continue;
    const hidden = hiddenByOptionId.get(raw.id);
    if (isAgentMode(raw)) {
      const picked = options.find((option) => option.id === raw.id)?.value;
      if (typeof picked === "string" && hidden?.has(picked)) {
        options = replaceOption(options, raw.id, undefined);
      }
      continue;
    }
    const isOffered = (value: ProviderOptionSelection["value"]) =>
      offered.options.some((choice) => choice.id === value);
    const offeredDefault = selectDefault(offered);
    const level = selected.level?.optionId === raw.id ? selected.level.value : undefined;
    if (level !== undefined && !isOffered(level)) model = selected.model.slug;
    const stated = statedValue(raw, descriptors, options) ?? level;
    if (stated !== undefined) {
      if (!isOffered(stated)) options = replaceOption(options, raw.id, offeredDefault);
      continue;
    }
    const nativeDefault = selectDefault(raw);
    if (
      nativeDefault !== undefined &&
      hidden?.has(nativeDefault) &&
      offeredDefault !== undefined &&
      offeredDefault !== nativeDefault
    ) {
      options = replaceOption(options, raw.id, offeredDefault);
    }
  }
  if (options === savedOptions && model === selection.model) return selection;
  const { options: _options, ...rest } = selection;
  return { ...rest, model, ...(options.length === 0 ? {} : { options }) };
}
