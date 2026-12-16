import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  canRemoveRoute,
  ConnectionOnboarding,
  type ConnectionRoute,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
  isLearned,
  isPairedOverConnect,
  isRelayLearnedRoute,
  signsInThroughConnect,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { linkBackBlockLabel, linkBatchBlockLabel } from "@t3tools/client-runtime/link-batch";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import {
  AuthAccessReadScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  isManagedSettingPath,
  parseEnvironmentTagInput,
  type PeerLinkSummary,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { openUrl } from "../../platform/native.ts";
import {
  environmentCatalog,
  environmentPresentations,
  pairRouteDirectly,
} from "../../state/environments.ts";
import {
  LINK_BACK_ACCESSES,
  linkBackFromTarget,
  peerLinkEnvironment,
  useLinkBackOffers,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  describeOutdatedServer,
  environmentSession,
  serverEnvironment,
  updateOutdatedServer,
  useEnvironmentScope,
  useWritableEnvironments,
} from "../../state/server.ts";
import { LINK_ACCESS_CHOICES } from "../thread/LinkRequestCard.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, ChoiceRow, ConfirmRow, Note, TextBlock } from "./controls.tsx";
import { checkEnvironmentUpdate } from "./environmentUpdate.ts";
import { hostCapabilityLabels, platformLabel } from "./hostCapabilities.ts";
import { linkBackOutcomeText, serverLinkBackAvailable, serverLinkBackOutcome } from "./linkBack.ts";

function failureText(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver,
): string | null {
  if (result._tag === "Success") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure, resolve) ?? failure.message)
    : resolve(msg("The action could not be completed. Try again."));
}

/** The saved routes in the order the client tries them, reorderable and removable. */
export function RoutesSection(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const m = useMessages();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(props.environmentId);
  const prepared = useAtomValue(
    environmentSession.preparedConnectionValueAtom(props.environmentId),
  );
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const [armed, setArmed] = useState<string | null>(null);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairFailure, setPairFailure] = useState<string | null>(null);
  if (entry === undefined) return null;
  const routes = connectionRoutes(entry);
  const ids = routes.map((route) => connectionRouteId(route.target));
  const connected = presentation?.connection.phase === "connected";
  const activeId =
    connected && Option.isSome(prepared) ? connectionRouteId(prepared.value.target) : null;
  const refused = new Set(presentation?.refusedRouteIds ?? []);
  // A code is minted over the live session, on a host that can bind it to this device.
  const canMintDirectPairing =
    signsInThroughConnect(routes.find((route) => connectionRouteId(route.target) === activeId)) &&
    Option.isSome(prepared) &&
    ConnectionOnboarding.supportsDirectPairing(prepared.value.descriptor);
  const pairDirectly = (route: ConnectionRoute) => {
    const routeId = connectionRouteId(route.target);
    setPairing(routeId);
    setPairFailure(null);
    void runAtomCommand(appAtomRegistry, pairRouteDirectly, {
      environmentId: props.environmentId,
      routeId,
    }).then((result) => {
      setPairing(null);
      setPairFailure(failureText(result, mNow));
    });
  };

  const move = (from: number, to: number) => {
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    void runAtomCommand(appAtomRegistry, environmentCatalog.reorderRoutes, {
      environmentId: props.environmentId,
      routeIds: next,
    });
  };
  const remove = (route: ConnectionRoute) =>
    void runAtomCommand(appAtomRegistry, environmentCatalog.removeRoute, {
      environmentId: props.environmentId,
      routeId: connectionRouteId(route.target),
    });

  const arrow = (name: string, enabled: boolean, onPress: () => void) => (
    <Pressable onPress={enabled ? onPress : () => undefined} layout={{ padding: 6 }}>
      <Icon name={name} size={15} color={enabled ? theme.muted : theme.tertiary} />
    </Pressable>
  );

  return (
    <GroupedSection
      title={m(msg("Routes"))}
      footer={
        pairFailure ??
        m(
          msg(
            "Tried in this order. Add a route by pairing this environment again with a link from another network.",
          ),
        )
      }
    >
      {routes.map((route, index) => {
        const id = ids[index]!;
        const status =
          id === activeId
            ? m(msg("In use"))
            : refused.has(id)
              ? m(msg("Sign-in refused"))
              : undefined;
        const origin = isLearned(route)
          ? m(msg("found automatically"))
          : isPairedOverConnect(route)
            ? m(msg("paired directly"))
            : undefined;
        const subtitle = [connectionRouteAddress(route), origin, status]
          .filter(Boolean)
          .join(" · ");
        return (
          <GroupedRow
            key={id}
            title={connectionRouteLabelText(route, m)}
            {...(subtitle === "" ? {} : { subtitle })}
            accessory={
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                {canMintDirectPairing && isRelayLearnedRoute(route) ? (
                  <Pressable
                    onPress={pairing === null ? () => pairDirectly(route) : () => undefined}
                    layout={{ padding: 6 }}
                  >
                    <Text fontSize={15} color={pairing === id ? theme.tertiary : theme.primaryText}>
                      {pairing === id ? m(msg("Pairing…")) : m(msg("Pair directly"))}
                    </Text>
                  </Pressable>
                ) : null}
                {arrow("chevron.up", index > 0, () => move(index, index - 1))}
                {arrow("chevron.down", index < routes.length - 1, () => move(index, index + 1))}
                {canRemoveRoute(routes, route) ? (
                  <Pressable
                    onPress={() => {
                      if (armed === id) {
                        setArmed(null);
                        remove(route);
                      } else setArmed(id);
                    }}
                    layout={{ padding: 6 }}
                  >
                    {armed === id ? (
                      <Text fontSize={15} color={theme.danger}>
                        {m(msg("Remove"))}
                      </Text>
                    ) : (
                      <Icon name="minus.circle" size={17} color={theme.danger} />
                    )}
                  </Pressable>
                ) : null}
              </View>
            }
          />
        );
      })}
    </GroupedSection>
  );
}

function supportsEnvironmentUpdate(capabilities: {
  readonly serverSelfUpdate?: string | undefined;
  readonly desktopAppUpdate?: boolean | undefined;
}) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

/** The T3 Code version on the environment, a release check and the update itself. */
export function ServerUpdateSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly outdated: boolean;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const state = useAtomValue(serverEnvironment.updateStateAtom(props.environmentId));
  const canMaintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const [check, setCheck] = useState<{
    readonly fromVersion: string;
    readonly targetVersion: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<"check" | "update" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const version = config?.environment.serverVersion ?? check?.fromVersion ?? null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, m);
  const running = state.status === "running";
  const release = check !== null && check.fromVersion === version ? check : null;
  const canUpdate = props.outdated
    ? true
    : props.connected &&
      canMaintain &&
      capabilities !== undefined &&
      supportsEnvironmentUpdate(capabilities);

  const runCheck = async () => {
    if (busy !== null || running) return;
    setBusy("check");
    setError(null);
    setNotice(null);
    let fromVersion = version;
    if (props.outdated || fromVersion === null) {
      const described = await runAtomCommand(
        appAtomRegistry,
        describeOutdatedServer,
        props.environmentId,
      );
      if (described._tag !== "Success") {
        setBusy(null);
        setError(failureText(described, mNow));
        return;
      }
      fromVersion = described.value.serverVersion;
    }
    const result = await runAtomCommand(appAtomRegistry, checkEnvironmentUpdate, fromVersion);
    setBusy(null);
    if (result._tag === "Success") setCheck({ fromVersion, targetVersion: result.value });
    else setError(failureText(result, mNow));
  };

  const runUpdate = async (targetVersion: string, fromVersion: string) => {
    if (busy !== null || running) return;
    setBusy("update");
    setError(null);
    const result = props.outdated
      ? await runAtomCommand(appAtomRegistry, updateOutdatedServer, {
          environmentId: props.environmentId,
          input: { targetVersion },
          fromVersion,
        })
      : await runAtomCommand(appAtomRegistry, serverEnvironment.updateServer, {
          environmentId: props.environmentId,
          input: { targetVersion },
        });
    setBusy(null);
    if (result._tag === "Success") setNotice(mNow(msg`Updated to ${{ version: targetVersion }}.`));
    else setError(failureText(result, mNow));
  };

  const status = running
    ? state.stage === "resuming"
      ? m(msg("Restarting and reconnecting…"))
      : state.stage === "installing"
        ? m(msg("Installing update…"))
        : m(msg("Downloading update…"))
    : props.outdated && release === null
      ? m(msg`This app needs a newer version of ${{ product: "T3 Code" }} on this machine.`)
      : release === null
        ? null
        : release.targetVersion === null
          ? m(msg("You are up to date."))
          : m(msg`Version ${{ version: release.targetVersion }} is available.`);

  return (
    <GroupedSection title="T3 Code">
      <TextBlock
        title={version === null ? m(msg("Update required")) : m(msg`Version ${{ version }}`)}
        lines={[
          managedPolicy === undefined
            ? undefined
            : m(msg`Managed by ${{ organization: managedPolicy.organization }}.`),
          updatesDenial,
          updatesDenial === undefined ? status : undefined,
          notice,
          capabilities?.serverSelfUpdate === "desktop-managed"
            ? m(msg("The desktop app on this machine closes and relaunches to update."))
            : undefined,
        ]}
      />
      {supportUrl === undefined ? null : (
        <ActionRow
          icon="questionmark.bubble"
          title={m(msg`Get help from ${{ organization: managedPolicy?.organization ?? "" }}`)}
          onPress={() => openUrl(supportUrl)}
        />
      )}
      {error !== null || state.status === "failed" ? (
        <TextBlock
          lines={[error ?? (state.status === "failed" ? serverUpdateFailureText(state, m) : null)]}
          tone="danger"
        />
      ) : null}
      {updatesDenial !== undefined ? null : (
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Check for updates"))}
          busyTitle={m(msg("Checking…"))}
          busy={busy === "check"}
          disabled={running || (!props.connected && !props.outdated)}
          onPress={() => void runCheck()}
        />
      )}
      {release?.targetVersion != null && canUpdate && updatesDenial === undefined ? (
        <ConfirmRow
          icon="arrow.up.circle"
          title={
            state.status === "failed"
              ? m(msg("Retry update"))
              : m(msg`Update to ${{ version: release.targetVersion }}`)
          }
          confirmTitle={m(
            msg("Tap again to update and restart. Running threads may be interrupted."),
          )}
          disabled={busy !== null || running}
          onConfirm={() => void runUpdate(release.targetVersion!, release.fromVersion)}
        />
      ) : null}
    </GroupedSection>
  );
}

function canUpdateProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const PROVIDER_UPDATE_LABELS = {
  idle: undefined,
  queued: msg("Update queued"),
  running: msg("Update running"),
  succeeded: msg("Update succeeded"),
  failed: msg("Update failed"),
  unchanged: msg("Update unchanged"),
} as const;

/** Each enabled provider's version, with refresh and in-place updates. */
export function ProvidersSection(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canManage = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const [updatingProviders, setUpdatingProviders] = useState<
    ReadonlySet<ServerProvider["instanceId"]>
  >(() => new Set());
  const updatingProvidersRef = useRef(new Set<ServerProvider["instanceId"]>());
  const [error, setError] = useState<string | null>(null);
  if (config === null) return null;
  const providerBusy = config.providers.some(
    (provider) =>
      provider.updateState?.status === "running" || provider.updateState?.status === "queued",
  );
  const runRefresh = async () => {
    if (refreshingRef.current || providerBusy || updatingProvidersRef.current.size > 0) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.refreshProviders, {
      environmentId: props.environmentId,
      input: { refreshModels: true, reloadSecrets: true },
    });
    refreshingRef.current = false;
    setRefreshing(false);
    setError(failureText(result, mNow));
  };
  // Provider updates run concurrently on the server; only environment-wide refresh waits for them.
  const runProviderUpdate = (provider: ServerProvider) => {
    const instanceId = provider.instanceId;
    if (refreshingRef.current || updatingProvidersRef.current.has(instanceId) || !canManage) return;
    updatingProvidersRef.current.add(instanceId);
    setUpdatingProviders((previous) => new Set(previous).add(instanceId));
    setError(null);
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateProvider, {
      environmentId: props.environmentId,
      input: { provider: provider.driver, instanceId },
    }).then((result) => {
      updatingProvidersRef.current.delete(instanceId);
      setUpdatingProviders((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
      setError(failureText(result, mNow));
    });
  };

  return (
    <GroupedSection title={m(msg("Providers"))}>
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Refresh providers"))}
        busyTitle={m(msg("Refreshing…"))}
        busy={refreshing}
        disabled={!canRead || refreshing || providerBusy || updatingProviders.size > 0}
        onPress={() => void runRefresh()}
      />
      {config.providers
        .filter((provider) => provider.enabled)
        .map((provider) => {
          const name = provider.displayName ?? provider.driver;
          const installed = provider.installed
            ? (provider.version ?? m(msg("Version unknown")))
            : m(msg("Not installed"));
          const latest = provider.versionAdvisory?.latestVersion;
          const update = provider.updateState;
          const providerUpdating = updatingProviders.has(provider.instanceId);
          return (
            <View key={provider.instanceId}>
              <TextBlock
                title={name}
                lines={[
                  latest == null
                    ? installed
                    : m(msg`${{ version: installed }} · Latest ${{ latest }}`),
                  update === undefined || update.status === "idle"
                    ? undefined
                    : (update.message ?? m(PROVIDER_UPDATE_LABELS[update.status])),
                  provider.compatibilityAdvisory?.message,
                  provider.unavailableReason ?? provider.message,
                  provider.versionAdvisory?.status === "behind_latest" &&
                  !provider.versionAdvisory.canUpdate
                    ? m(msg("Update this provider on the environment's machine."))
                    : undefined,
                ]}
              />
              {canUpdateProvider(provider) ? (
                <ActionRow
                  icon="arrow.up.circle"
                  title={m(msg`Update ${{ provider: name }}`)}
                  busy={providerUpdating}
                  disabled={!canManage || refreshing || providerUpdating}
                  onPress={() => runProviderUpdate(provider)}
                />
              ) : null}
            </View>
          );
        })}
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </GroupedSection>
  );
}

const MAX_ENVIRONMENT_TAGS = 16;
const TAG_PLACEHOLDER = "gpu, home-lab";

/**
 * The labels agents pick this machine by, such as `gpu` or `home-lab`. Editable by a session
 * that writes settings, unless managed policy locks them.
 */
export function EnvironmentTagsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canWrite = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const [draft, setDraft] = useState<{ readonly over: string; readonly text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!props.connected || config?.environment.capabilities.environmentTags !== true) return null;
  const managed = isManagedSettingPath(config.managedPolicy, "environmentTags");
  const editable = canWrite && canUpdate && !managed;
  const saved = (config.settings.environmentTags ?? []).join(", ");
  if (!editable && saved === "") return null;
  const footer =
    managed && config.managedPolicy !== undefined
      ? m(msg`Managed by ${{ organization: config.managedPolicy.organization }}.`)
      : m(msg("Agents pick a machine by its tags, such as gpu or home-lab."));
  if (!editable) {
    return (
      <GroupedSection title={m(msg("Tags"))} footer={footer}>
        <TextBlock lines={[saved]} />
      </GroupedSection>
    );
  }
  const text = draft?.over === saved ? draft.text : saved;
  const { tags, invalid } = parseEnvironmentTagInput(text);
  const tooMany = tags.length > MAX_ENVIRONMENT_TAGS;
  const dirty = tags.join(", ") !== saved;
  const problem =
    invalid.length > 0
      ? m(
          msg`Not valid tags: ${{ tags: invalid.join(", ") }}. Use lowercase letters, numbers, dots, dashes and underscores, up to 32 characters, starting with a letter or number.`,
        )
      : tooMany
        ? m(msg("Up to 16 tags."))
        : null;
  const save = async () => {
    if (saving || problem !== null) return;
    setSaving(true);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: props.environmentId,
      input: { patch: { environmentTags: tags } },
    });
    setSaving(false);
    setError(failureText(result, mNow));
    if (result._tag === "Success") setDraft(null);
  };
  return (
    <GroupedSection title={m(msg("Tags"))} footer={footer}>
      <View
        layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
      >
        <View
          layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
          style={{ background: theme.inputBackground, cornerRadius: 12 }}
        >
          <TextInput
            key={saved}
            defaultValue={saved}
            placeholder={TAG_PLACEHOLDER}
            onTextChanged={(change) => setDraft({ over: saved, text: change.text })}
            layout={{ minHeight: 36 }}
          />
        </View>
        {problem === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {problem}
          </Text>
        )}
        {error === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        )}
        {dirty ? (
          <View layout={{ alignItems: "flex-end" }}>
            <Button
              label={saving ? m(msg("Saving…")) : m(msg("Save"))}
              disabled={saving || problem !== null}
              onPress={() => void save()}
            />
          </View>
        ) : null}
      </View>
    </GroupedSection>
  );
}

/** What the host reports about itself, such as a GUI session or a GPU. Read-only. */
export function HostCapabilitiesSection(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const labels =
    config?.hostCapabilities === undefined ? [] : hostCapabilityLabels(config.hostCapabilities, m);
  if (labels.length === 0) return null;
  return (
    <GroupedSection title={m(msg("Host"))}>
      <TextBlock lines={labels} />
    </GroupedSection>
  );
}

const NO_LINKS = Atom.make(
  AsyncResult.initial<{ readonly links: ReadonlyArray<PeerLinkSummary> }>(),
);

/** The environments this one is linked to: their health, what they report, unlink and link back. */
export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connected: boolean;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(props.environmentId));
  const supported = props.connected && canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : NO_LINKS;
  const result = useAtomValue(listAtom);
  const refresh = useAtomRefresh(listAtom);
  const focused = useIsFocused();
  const [nowMs] = useState(Date.now);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen asks again.
  useEffect(() => {
    if (!supported || !focused) return;
    refresh();
  }, [supported, focused, refresh]);
  const [error, setError] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState<EnvironmentId | null>(null);
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? [];
  if (!supported || links.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  const unlink = async (link: PeerLinkSummary) => {
    if (unlinking !== null) return;
    setUnlinking(link.environmentId);
    setError(null);
    const outcome = await runAtomCommand(appAtomRegistry, peerLinkEnvironment.unlink, {
      environmentId: props.environmentId,
      input: { environmentId: link.environmentId },
    });
    setUnlinking(null);
    setError(failureText(outcome, mNow));
  };
  return (
    <GroupedSection
      title={m(msg`Linked from ${{ environment: props.environmentLabel }}`)}
      {...(error === null ? {} : { footer: error })}
    >
      {links.map((link) => (
        <LinkedEnvironmentRow
          key={link.environmentId}
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          sourceSupportsLinkBack={config?.environment.capabilities.peerReciprocalLink === true}
          link={link}
          now={now}
          canUnlink={canUnlink}
          unlinking={unlinking === link.environmentId}
          onUnlink={() => void unlink(link)}
        />
      ))}
    </GroupedSection>
  );
}

function LinkedEnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sourceSupportsLinkBack: boolean;
  readonly link: PeerLinkSummary;
  readonly now: DateTime.Utc;
  readonly canUnlink: boolean;
  readonly unlinking: boolean;
  readonly onUnlink: () => void;
}) {
  const m = useMessages();
  const { link } = props;
  const health = peerLinkHealth(link, props.now);
  const status =
    health.kind === "expired"
      ? m(msg("Expired. Link it again with a new pairing code."))
      : health.kind === "unreachable"
        ? (health.detail ?? m(msg("Not answering right now.")))
        : health.kind === "failing"
          ? health.detail
          : health.expiresInDays !== null
            ? m(
                msg`${plural(
                  { count: health.expiresInDays },
                  {
                    one: part`Expires in ${{ count: health.expiresInDays }} day`,
                    other: part`Expires in ${{ count: health.expiresInDays }} days`,
                  },
                )}`,
              )
            : m(msg("Reachable"));
  const healthy = health.kind === "reachable" && health.expiresInDays === null;
  const accessChoice = LINK_ACCESS_CHOICES.find((choice) => choice.access === link.access);
  return (
    <View>
      <TextBlock
        title={link.label}
        lines={[
          accessChoice === undefined ? link.access : m(accessChoice.label),
          link.platform === undefined ? undefined : platformLabel(link.platform),
          ...(link.hostCapabilities === undefined
            ? []
            : hostCapabilityLabels(link.hostCapabilities, m)),
          link.tags === undefined || link.tags.length === 0 ? undefined : link.tags.join(", "),
          healthy ? status : undefined,
        ]}
      />
      {healthy ? null : <TextBlock lines={[status]} tone="danger" />}
      <LinkBackControl
        environmentId={props.environmentId}
        environmentLabel={props.environmentLabel}
        sourceSupports={props.sourceSupportsLinkBack}
        link={link}
      />
      {props.canUnlink ? (
        <ConfirmRow
          icon="xmark.circle"
          title={m(msg("Unlink"))}
          confirmTitle={m(msg("Tap again to unlink. Agents here stop working there."))}
          destructive
          disabled={props.unlinking}
          onConfirm={props.onUnlink}
        />
      ) : null}
    </View>
  );
}

type LinkBackRoute =
  | { readonly kind: "client" }
  | { readonly kind: "server" }
  | { readonly kind: "note"; readonly text: string };

/**
 * Asks the linked machine to link back here. Done by this app when it can reach both machines;
 * else by the environment holding the link, when the link allows it. A failure is reported on
 * this row and never touches the link above it.
 */
function LinkBackControl(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sourceSupports: boolean;
  readonly link: PeerLinkSummary;
}) {
  const m = useMessages();
  const { link } = props;
  const peerId = link.environmentId;
  const [open, setOpen] = useState(false);
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{
    readonly linked: boolean;
    readonly text: string;
  } | null>(null);
  const peer = useAtomValue(environmentPresentations.presentationAtom(peerId));
  const offers = useLinkBackOffers(props.environmentId, [peerId], open);
  const permitted = useAtomValue(
    peerLinkEnvironment.linkBack.permissionAtom(props.environmentId, {
      environmentId: peerId,
      access,
    }),
  );
  const peerWritable = useWritableEnvironments([peerId]).has(peerId);
  const peerConnected = peer?.connection.phase === "connected";
  const peerList = useAtomValue(
    open && peerConnected && peerWritable && offersLinkedEnvironments(peer.serverConfig)
      ? peerLinkEnvironment.list({ environmentId: peerId, input: {} })
      : NO_LINKS,
  );
  const names = { source: props.environmentLabel, target: link.label };
  const offer = offers.offerFor(peerId);
  const peerLinks = AsyncResult.getOrElse(peerList, () => null)?.links ?? null;
  const hasMintableAccess = LINK_BACK_ACCESSES.some((level) => offers.mintable.has(level));
  const route: LinkBackRoute =
    offer.kind === "offered"
      ? { kind: "client" }
      : peerLinks?.some(
            (candidate) =>
              candidate.environmentId === props.environmentId && candidate.status !== "expired",
          )
        ? {
            kind: "note",
            text: m(
              msg`${{ target: names.target }} already links back to ${{ source: names.source }}.`,
            ),
          }
        : serverLinkBackAvailable({
              link,
              sourceSupports: props.sourceSupports,
              targetSupports:
                peer?.serverConfig == null
                  ? undefined
                  : peer.serverConfig.environment.capabilities.peerReciprocalLink === true,
            }) && hasMintableAccess
          ? { kind: "server" }
          : offer.kind === "blocked"
            ? { kind: "note", text: linkBackBlockLabel(offer.reason, names, m) }
            : peerConnected && peerLinks === null && AsyncResult.isInitial(peerList)
              ? { kind: "note", text: m(msg("Checking…")) }
              : {
                  kind: "note",
                  text: linkBatchBlockLabel(peerConnected ? "links_unknown" : "not_connected", m),
                };
  const mintable = offers.mintable.has(access) && (route.kind !== "server" || permitted);

  const submit = async () => {
    if (busy || route.kind === "note") return;
    setBusy(true);
    setOutcome(null);
    if (route.kind === "client" && offers.source !== null) {
      const result = await linkBackFromTarget({
        source: offers.source,
        targetId: peerId,
        access,
      });
      setOutcome({
        linked: result.kind === "linked",
        text: linkBackOutcomeText(result, names, mNow),
      });
    } else if (route.kind === "server") {
      const result = await runAtomCommand(
        appAtomRegistry,
        peerLinkEnvironment.linkBack,
        {
          environmentId: props.environmentId,
          input: {
            environmentId: peerId,
            access,
            ifUnlinked: true,
            ...(offers.source !== null && offers.source.urls.length > 0
              ? { urls: offers.source.urls }
              : {}),
          },
        },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Success") {
        setOutcome(serverLinkBackOutcome(result.value, names, mNow));
      } else if (!isAtomCommandInterrupted(result)) {
        setOutcome({
          linked: false,
          text: linkBackOutcomeText(
            { kind: "failed", failure: "other", detail: null },
            names,
            mNow,
          ),
        });
      }
    }
    setBusy(false);
    setOpen(false);
  };

  return (
    <View>
      <ActionRow
        icon="arrow.left.arrow.right"
        title={m(msg("Link back…"))}
        disabled={busy}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        route.kind === "note" ? (
          <TextBlock lines={[route.text]} />
        ) : (
          <View>
            <TextBlock
              title={m(msg("What agents there may do here"))}
              lines={[
                m(
                  msg`Agents on ${{ target: names.target }} can then work on ${{ source: names.source }} too.`,
                ),
              ]}
            />
            {LINK_BACK_ACCESSES.flatMap((choice) => {
              const option = LINK_ACCESS_CHOICES.find((candidate) => candidate.access === choice);
              return option === undefined
                ? []
                : [
                    <ChoiceRow
                      key={option.access}
                      title={m(option.label)}
                      description={m(option.description)}
                      selected={option.access === access}
                      disabled={!offers.mintable.has(option.access)}
                      onPress={() => setAccess(option.access)}
                    />,
                  ];
            })}
            <View
              layout={{
                alignItems: "flex-end",
                paddingLeft: 18,
                paddingRight: 18,
                paddingBottom: 12,
              }}
            >
              <Button
                label={
                  busy
                    ? m(msg("Linking…"))
                    : m(msg({ context: "verb, confirms linking the machine" })`Link`)
                }
                tone="primary"
                disabled={busy || !mintable}
                onPress={() => void submit()}
              />
            </View>
          </View>
        )
      ) : null}
      {outcome === null ? null : (
        <TextBlock
          lines={[outcome.text]}
          {...(outcome.linked ? {} : { tone: "danger" as const })}
        />
      )}
    </View>
  );
}
