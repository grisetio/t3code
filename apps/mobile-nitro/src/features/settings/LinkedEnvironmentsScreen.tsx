import { linkBackBlockLabel, linkBatchBlockLabel } from "@t3tools/client-runtime/link-batch";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import {
  type LinkDraft,
  peerLinkStatusText,
  renewLinkDraft,
} from "@t3tools/client-runtime/link-form";
import {
  linkedEnvironmentsUnavailable,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { linkDraftAtom } from "../../state/linkDraft.ts";
import {
  peerLinkEnvironment,
  linkBackFromTarget,
  LINK_BACK_ACCESSES,
  useLinkBackOffers,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  serverEnvironment,
  useEnvironmentScope,
  useWritableEnvironments,
  useMintableLinkAccess,
} from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { hostCapabilityLabels, platformLabel } from "./hostCapabilities.ts";
import { linkBackOutcomeText, serverLinkBackAvailable, serverLinkBackOutcome } from "./linkBack.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { alert, confirm, showAlert } from "../../ui/uikit.ts";
import { accessLabel, LINK_ACCESS_CHOICES } from "../thread/LinkRequestCard.tsx";
import { ActionRow, ChoiceRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

interface SectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

/** The machines an environment's agents can work on, with what each link needs. */
export function LinkedEnvironmentsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["LinkedEnvironments"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const unavailable = linkedEnvironmentsUnavailable(
    {
      saved: presentation !== null,
      connected: presentation?.connection.phase === "connected",
      canRead,
      config,
    },
    m,
  );
  if (presentation === null || unavailable !== null) {
    return (
      <SettingsPage>
        <Note>{unavailable ?? ""}</Note>
      </SettingsPage>
    );
  }
  return (
    <LinkedEnvironments
      environmentId={environmentId}
      environmentLabel={presentation.entry.target.label}
    />
  );
}

const startOfMinute = (nowMs: number) => nowMs - (nowMs % 60_000);

function LinkedEnvironments({ environmentId, environmentLabel }: SectionProps) {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const sourceSupports = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.peerReciprocalLink === true,
  );
  const mintable = useMintableLinkAccess(environmentId);
  const mayLinkBack = LINK_BACK_ACCESSES.some((level) => mintable.has(level));
  const listAtom = peerLinkEnvironment.list({ environmentId, input: {} });
  const result = useAtomValue(listAtom);
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? null;
  const known = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const [forgetting, setForgetting] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const now = DateTime.makeUnsafe(useSecondClock(true, startOfMinute));
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const shown = focused && foreground;
  // Links change outside this client and are not pushed, so showing the page asks again.
  useEffect(() => {
    if (shown && !appAtomRegistry.get(listAtom).waiting) appAtomRegistry.refresh(listAtom);
  }, [shown, listAtom]);

  const openForm = (draft: LinkDraft | null) => {
    if (draft !== null) appAtomRegistry.set(linkDraftAtom(environmentId), draft);
    // Connect hosts are listed only once something asked for them, so ask on open.
    const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
    if (discovery.environments.size === 0 && !discovery.refreshing) {
      void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
        reportFailure: false,
      });
    }
    navigation.push("LinkEnvironment", { environmentId });
  };
  const forget = async (link: PeerLinkSummary) => {
    const confirmed = await confirm({
      title: m(msg`Forget ${{ label: link.label }}?`),
      message: m(msg`Agents on ${{ environment: environmentLabel }} stop working there.`),
      confirmText: m(msg("Forget")),
      destructive: true,
    });
    if (!confirmed) return;
    setForgetting((ids) => new Set(ids).add(link.environmentId));
    const unlinked = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.unlink,
      { environmentId, input: { environmentId: link.environmentId } },
      { reportFailure: false },
    );
    setForgetting((ids) => new Set([...ids].filter((id) => id !== link.environmentId)));
    if (unlinked._tag === "Success") {
      if (unlinked.value.removed && unlinked.value.endedThere !== true) {
        alert(
          mNow(msg`${{ label: link.label }} did not answer`),
          mNow(
            msg`Revoke "T3 Code · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
          ),
        );
      }
    } else if (!isAtomCommandInterrupted(unlinked)) {
      alert(mNow(msg("Could not forget the link")), atomCommandFailureMessage(unlinked, mNow));
    }
  };
  const open = async (link: PeerLinkSummary, status: string) => {
    const actions = [
      ...(canLink
        ? [
            {
              title: m(msg("Link again")),
              run: () => openForm(renewLinkDraft(link, known.has(link.environmentId))),
            },
          ]
        : []),
      ...(canUnlink
        ? [{ title: m(msg("Forget")), style: "destructive" as const, run: () => void forget(link) }]
        : []),
    ];
    const choice = await showAlert(
      link.label,
      [`${accessLabel(link.access, m)} · ${status}`, ...link.urls].join("\n"),
      [{ title: m(msg("Close")), style: "cancel" }, ...actions],
    );
    actions[choice - 1]?.run();
  };

  const rows = [
    ...(canLink
      ? [
          <GroupedRow
            key="link"
            icon="plus"
            title={m(msg("Link an environment"))}
            chevron
            onPress={() => openForm(null)}
          />,
        ]
      : []),
    ...(result._tag === "Failure"
      ? [
          <ProblemRow
            key="problem"
            title={m(msg("Could not load linked environments"))}
            reason={atomCommandFailureMessage(result, m)}
          />,
        ]
      : links === null
        ? [<GroupedRow key="loading" title={m(msg("Loading linked environments…"))} disabled />]
        : []),
    ...(links ?? []).map((link) => (
      <LinkRow
        key={link.environmentId}
        link={link}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        sourceSupports={sourceSupports}
        mayLinkBack={mayLinkBack}
        now={now}
        disabled={forgetting.has(link.environmentId)}
        onOpen={open}
      />
    )),
  ];
  // One List cell per row: a machine that links to its short-lived VMs has thousands of links,
  // and Android aborts the app when they all have views.
  return (
    <SettingsPage lazy gap={0}>
      {rows.map((row, index) => (
        <CardRow key={row.key} first={index === 0} last={index === rows.length - 1}>
          {row}
        </CardRow>
      ))}
      <Text
        key="footer"
        fontSize={size("footnote")}
        color={theme.muted}
        numberOfLines={0}
        layout={{ paddingTop: rem(0.5), paddingLeft: rem(1), paddingRight: rem(1) }}
      >
        {m(msg`Agents on ${{ environment: environmentLabel }} can work with threads there.`)}
      </Text>
    </SettingsPage>
  );
}

function LinkRow(
  props: SectionProps & {
    readonly sourceSupports: boolean;
    readonly mayLinkBack: boolean;
    readonly link: PeerLinkSummary;
    readonly now: DateTime.Utc;
    readonly disabled: boolean;
    readonly onOpen: (link: PeerLinkSummary, status: string) => Promise<void>;
  },
) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = props;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ReturnType<typeof serverLinkBackOutcome> | null>(null);
  const peer = useAtomValue(environmentPresentations.presentationAtom(link.environmentId));
  const health = peerLinkHealth(link, props.now);
  const status = peerLinkStatusText(health, m);
  const healthy = health.kind === "reachable" && health.expiresInDays === null;
  const canLinkBack =
    props.mayLinkBack &&
    health.kind !== "expired" &&
    (peer?.connection.phase === "connected" ||
      serverLinkBackAvailable({
        link,
        sourceSupports: props.sourceSupports,
        targetSupports: peer?.serverConfig?.environment.capabilities.peerReciprocalLink,
      }));
  return (
    <View>
      <GroupedRow
        icon="link"
        title={link.label}
        subtitle={status}
        subtitleLines={1}
        {...(healthy ? {} : { subtitleColor: theme.danger })}
        disabled={props.disabled}
        chevron
        onPress={() => void props.onOpen(link, status)}
      />
      <TextBlock
        lines={[
          accessLabel(link.access, m),
          link.platform === undefined ? undefined : platformLabel(link.platform),
          ...(link.hostCapabilities === undefined
            ? []
            : hostCapabilityLabels(link.hostCapabilities, m)),
          link.tags?.join(", ") || undefined,
        ]}
      />
      {canLinkBack ? (
        <ActionRow
          icon="arrow.left.arrow.right"
          title={m(msg("Link back…"))}
          disabled={props.disabled || busy}
          onPress={() => {
            setOutcome(null);
            setOpen(!open);
          }}
        />
      ) : null}
      {open && canLinkBack ? (
        <LinkBackControl
          link={link}
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          sourceSupports={props.sourceSupports}
          busy={busy}
          onStart={() => setBusy(true)}
          onDone={(result) => {
            setBusy(false);
            setOpen(false);
            setOutcome(result);
          }}
        />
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

/** One row of a separated GroupedSection, as a list cell of its own. */
function CardRow(props: {
  readonly first: boolean;
  readonly last: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ overflow: "hidden" }}
      style={{
        background: theme.groupedCard,
        cornerRadius: props.first || props.last ? (Platform.OS === "android" ? 28 : 24) : 0,
        maskedCorners: [
          ...(props.first ? (["topLeft", "topRight"] as const) : []),
          ...(props.last ? (["bottomLeft", "bottomRight"] as const) : []),
        ],
      }}
    >
      {props.first ? null : (
        <View layout={{ height: 1, marginLeft: 18 }} style={{ background: theme.separator }} />
      )}
      {props.children}
    </View>
  );
}

const NO_LINKS = Atom.make(
  AsyncResult.initial<{ readonly links: ReadonlyArray<PeerLinkSummary> }>(),
);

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
  readonly busy: boolean;
  readonly onStart: () => void;
  readonly onDone: (outcome: ReturnType<typeof serverLinkBackOutcome> | null) => void;
}) {
  const m = useMessages();
  const { link, busy } = props;
  const peerId = link.environmentId;
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const peer = useAtomValue(environmentPresentations.presentationAtom(peerId));
  const offers = useLinkBackOffers(props.environmentId, [peerId], true);
  const permitted = useAtomValue(
    peerLinkEnvironment.linkBack.permissionAtom(props.environmentId, {
      environmentId: peerId,
      access,
    }),
  );
  const peerWritable = useWritableEnvironments([peerId]).has(peerId);
  const peerConnected = peer?.connection.phase === "connected";
  const peerList = useAtomValue(
    peerConnected && peerWritable && offersLinkedEnvironments(peer.serverConfig)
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
    if (busy || !mintable || route.kind === "note") return;
    props.onStart();
    if (route.kind === "client" && offers.source !== null) {
      const result = await linkBackFromTarget({
        source: offers.source,
        targetId: peerId,
        access,
      });
      props.onDone({
        linked: result.kind === "linked",
        text: linkBackOutcomeText(result, names, mNow),
      });
    } else {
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
        props.onDone(serverLinkBackOutcome(result.value, names, mNow));
      } else if (!isAtomCommandInterrupted(result)) {
        props.onDone({
          linked: false,
          text: linkBackOutcomeText(
            { kind: "failed", failure: "other", detail: null },
            names,
            mNow,
          ),
        });
      } else props.onDone(null);
    }
  };

  return route.kind === "note" ? (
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
                disabled={busy || !offers.mintable.has(option.access)}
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
  );
}
