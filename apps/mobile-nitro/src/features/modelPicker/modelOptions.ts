import {
  canPickProvider,
  findSelectedModel,
} from "@t3tools/client-runtime/state/modelSelectionAvailability";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import {
  createProviderInstanceBadgeResolver,
  type ProviderInstanceBadge,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelCapabilities, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  compatibleProviderOptionSelections,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

export type ModelOption = {
  readonly key: string;
  readonly label: string;
  readonly shortName: string;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly providerIconUrl: string | null;
  readonly providerBadge: ProviderInstanceBadge | undefined;
  readonly driver: string;
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly isHidden: boolean;
  readonly notice?: string;
  readonly supportsAudioInput?: boolean;
  readonly capabilities: ModelCapabilities | null;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly selection: ModelSelection;
};

export type ProviderGroup = {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly providerIconUrl: string | null;
  readonly providerBadge: ProviderInstanceBadge | undefined;
  readonly driver: string;
  readonly models: ReadonlyArray<ModelOption>;
};

export { isModelSelectionUnavailable } from "@t3tools/client-runtime/state/modelSelectionAvailability";

/**
 * The row `selection` sits on. A saved alias sits on the catalog row of its own instance. The
 * row keeps its catalog slug, so compare with this and not with the row's selection.
 */
export function findModelOption(
  config: ServerConfig | null,
  options: ReadonlyArray<ModelOption>,
  selection: ModelSelection | null,
): ModelOption | null {
  if (!selection) return null;
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const slug = findSelectedModel(provider, selection.model)?.slug ?? selection.model;
  return (
    options.find(
      (option) =>
        option.selection.instanceId === selection.instanceId && option.selection.model === slug,
    ) ?? null
  );
}

/**
 * The models a thread may switch to, as apps/mobile's buildModelOptions lists them: providers the
 * policy allows, enabled for the project, installed and signed in; hidden models left out unless
 * selected; each provider's saved order. The current selection is always listed.
 */
export function buildModelOptions(
  config: ServerConfig | null,
  current: ModelSelection | null,
  projectId: ProjectId | null,
): ReadonlyArray<ModelOption> {
  if (config === null) return computeModelOptions(config, current, projectId);
  let byArguments = modelOptionsCache.get(config);
  if (!byArguments) {
    byArguments = new Map();
    modelOptionsCache.set(config, byArguments);
  }
  const key = JSON.stringify([hiddenSelection(config, current), projectId]);
  let options = byArguments.get(key);
  if (!options) {
    options = computeModelOptions(config, current, projectId);
    byArguments.set(key, options);
  }
  return options;
}

// A config is replaced, never changed, when the server pushes one. The composer, its menus and
// the picker each rebuild options on every render for every model offered, hundreds with some
// providers.
const modelOptionsCache = new WeakMap<ServerConfig, Map<string, ReadonlyArray<ModelOption>>>();

/** The selection changes the list only when it keeps a hidden model listed. */
function hiddenSelection(config: ServerConfig, current: ModelSelection | null) {
  const hidden = current
    ? config.settings?.providerModelPreferences?.[current.instanceId]?.hiddenModels
    : undefined;
  if (!current || !hidden?.length) return null;
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === current.instanceId,
  );
  const model = findSelectedModel(provider, current.model);
  return model && !model.isCustom && hidden.includes(model.slug)
    ? [current.instanceId, model.slug]
    : null;
}

function computeModelOptions(
  config: ServerConfig | null,
  current: ModelSelection | null,
  projectId: ProjectId | null,
): ReadonlyArray<ModelOption> {
  const options = new Map<string, ModelOption>();
  const providerBadgeFor = createProviderInstanceBadgeResolver(config);
  for (const provider of config?.providers ?? []) {
    if (!canPickProvider(config, provider, projectId)) continue;
    const providerLabel = resolveProviderInstanceDisplayName({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName,
    });
    const providerBadge = providerBadgeFor(provider.instanceId);
    const preferences = config?.settings?.providerModelPreferences?.[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    const selectedSlug =
      current?.instanceId === provider.instanceId
        ? findSelectedModel(provider, current.model)?.slug
        : undefined;
    const models = provider.models.filter(
      (model) => model.isCustom || !hidden.has(model.slug) || model.slug === selectedSlug,
    );
    if (order.size > 0) {
      models.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
    }
    for (const model of models) {
      const key = `${provider.instanceId}:${model.slug}`;
      options.set(key, {
        key,
        label: model.name,
        shortName:
          resolveModelShortName(
            model,
            isProviderDriverKind(provider.driver) ? provider.driver : null,
          ) ?? model.name,
        providerKey: provider.instanceId,
        providerLabel,
        providerIconUrl: provider.iconUrl ?? null,
        providerBadge,
        driver: provider.driver,
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        isHidden: !model.isCustom && hidden.has(model.slug),
        ...(model.notice ? { notice: model.notice } : {}),
        supportsAudioInput: model.supportsAudioInput === true,
        capabilities: model.capabilities,
        supportedRuntimeModes: provider.supportedRuntimeModes,
        selection: { instanceId: provider.instanceId, model: model.slug },
      });
    }
  }
  return [...options.values()];
}

export function groupByProvider(options: ReadonlyArray<ModelOption>): ReadonlyArray<ProviderGroup> {
  const groups = new Map<string, ProviderGroup & { models: ModelOption[] }>();
  for (const option of options) {
    const group = groups.get(option.providerKey);
    if (group) group.models.push(option);
    else
      groups.set(option.providerKey, {
        providerKey: option.providerKey,
        providerLabel: option.providerLabel,
        providerIconUrl: option.providerIconUrl,
        providerBadge: option.providerBadge,
        driver: option.driver,
        models: [option],
      });
  }
  return [...groups.values()];
}

/** The model's option descriptors (effort, fast mode, ultracode…) with the selection's values. */
export function optionDescriptors(option: ModelOption | null, selection: ModelSelection | null) {
  return option?.capabilities
    ? getProviderOptionDescriptors({ caps: option.capabilities, selections: selection?.options })
    : [];
}

/** `selection` with option `id` set to `value`. Other options the model cannot run with it move. */
export function withOption(
  option: ModelOption | null,
  selection: ModelSelection,
  id: string,
  value: ProviderOptionSelection["value"],
): ModelSelection {
  const picked = { id, value };
  return {
    ...selection,
    options: compatibleProviderOptionSelections(
      option?.capabilities?.optionDescriptors ?? [],
      [...(selection.options ?? []).filter((other) => other.id !== id), picked],
      [picked],
    ),
  };
}
