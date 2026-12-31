import { linkBackBlockLabel } from "@t3tools/client-runtime/link-batch";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages, T, Var } from "gt-react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type LinkDraft,
  peerLinkStatusText,
  renewLinkDraft,
} from "@t3tools/client-runtime/link-form";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { LegendList } from "@legendapp/list/react-native";
import { useFocusEffect } from "@react-navigation/native";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useRef, useState } from "react";
import { AppState, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { hostCapabilityLabels, platformLabel } from "./hostCapabilities";
import { linkBackOutcomeText, serverLinkBackAvailable, serverLinkBackOutcome } from "./linkBack";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { useScreenScrollBottomInset } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentServerConfig } from "../../state/entities";
import {
  peerLinkEnvironment,
  LINK_BACK_ACCESSES,
  linkBackFromTarget,
  useLinkBackOffers,
} from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useMintableLinkAccess } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { ProblemRow } from "../settings/components/ProblemRow";
import { accessLabel, LINK_SYMBOL, LinkBackAccessSection } from "../threads/LinkRequestCard";

type ListItem =
  | { readonly kind: "add" | "loading" }
  | { readonly kind: "problem"; readonly reason: string }
  | { readonly kind: "link"; readonly link: PeerLinkSummary };

/** The machines `environmentId`'s agents can work on, with what each link needs. */
export function LinkedEnvironmentsList(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Opens the link form, on a link to renew or empty. */
  readonly onLink: (draft: LinkDraft | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const screenInset = useScreenScrollBottomInset();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(props.environmentId));
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, {
    label: "unlink environment",
    reportFailure: false,
  });
  const [forgetting, setForgetting] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const known = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const mintable = useMintableLinkAccess(props.environmentId);
  const [linkingBack, setLinkingBack] = useState<PeerLinkSummary | null>(null);
  if (!supported) return null;
  const sourceSupports = config?.environment.capabilities.peerReciprocalLink === true;
  const mayLinkBack = LINK_BACK_ACCESSES.some((access) => mintable.has(access));
  const now = DateTime.makeUnsafe(nowMs);

  const forget = async (link: PeerLinkSummary) => {
    setForgetting((ids) => new Set(ids).add(link.environmentId));
    const result = await unlink({
      environmentId: props.environmentId,
      input: { environmentId: link.environmentId },
    });
    setForgetting((ids) => new Set([...ids].filter((id) => id !== link.environmentId)));
    if (result._tag === "Success") {
      if (result.value.removed && result.value.endedThere !== true) {
        Dialog.alert(
          gt`${{ label: link.label }} did not answer`,
          gt`Revoke "T3 Code · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
        );
      }
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not forget the link`, atomCommandFailureMessage(result, m));
    }
  };
  const confirmForget = (link: PeerLinkSummary) =>
    void Dialog.confirm({
      title: gt`Forget ${{ label: link.label }}?`,
      message: gt`Agents on ${{ environment: props.environmentLabel }} stop working there.`,
      confirmText: gt`Forget`,
      destructive: true,
      onConfirm: () => void forget(link),
    });
  const open = (link: PeerLinkSummary, status: string) =>
    Dialog.alert(
      link.label,
      [`${accessLabel(link.access, m)} · ${status}`, ...link.urls].join("\n"),
      [
        { text: gt`Close`, style: "cancel" },
        ...(canLink
          ? [
              {
                text: gt`Link again`,
                onPress: () => props.onLink(renewLinkDraft(link, known.has(link.environmentId))),
              },
            ]
          : []),
        ...(canUnlink
          ? [
              {
                text: gt`Forget`,
                style: "destructive" as const,
                onPress: () => confirmForget(link),
              },
            ]
          : []),
      ],
    );

  const items: ReadonlyArray<ListItem> = [
    ...(canLink ? [{ kind: "add" } as const] : []),
    ...(links.error
      ? [{ kind: "problem", reason: links.error } as const]
      : links.data === null
        ? [{ kind: "loading" } as const]
        : links.data.links.map((link) => ({ kind: "link", link }) as const)),
  ];
  const renderItem = ({ item, index }: { readonly item: ListItem; readonly index: number }) => (
    <View
      className="overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: index === 0 ? LIST_SECTION_RADIUS : 0,
        borderTopRightRadius: index === 0 ? LIST_SECTION_RADIUS : 0,
        borderBottomLeftRadius: index === items.length - 1 ? LIST_SECTION_RADIUS : 0,
        borderBottomRightRadius: index === items.length - 1 ? LIST_SECTION_RADIUS : 0,
      }}
    >
      {index > 0 ? (
        <View className="ml-4 bg-border-subtle" style={{ height: StyleSheet.hairlineWidth }} />
      ) : null}
      {row(item)}
    </View>
  );
  const row = (item: ListItem) => {
    switch (item.kind) {
      case "add":
        return (
          <ListRow icon="plus" label={gt`Link an environment`} onPress={() => props.onLink(null)} />
        );
      case "problem":
        return <ProblemRow title={gt`Could not load linked environments`} reason={item.reason} />;
      case "loading":
        return (
          <ListActionRow
            label={gt`Loading linked environments…`}
            loading
            onPress={() => undefined}
          />
        );
      case "link": {
        const { link } = item;
        const health = peerLinkHealth(link, now);
        const status = peerLinkStatusText(health, m);
        const healthy = health.kind === "reachable" && health.expiresInDays === null;
        const peer = presentations.get(link.environmentId);
        const canLinkBack =
          mayLinkBack &&
          health.kind !== "expired" &&
          (peer?.connection.phase === "connected" ||
            serverLinkBackAvailable({
              link,
              sourceSupports,
              targetSupports: peer?.serverConfig?.environment.capabilities.peerReciprocalLink,
            }));
        const facts = [
          accessLabel(link.access, m),
          ...(link.platform === undefined ? [] : [platformLabel(link.platform)]),
          ...(link.hostCapabilities === undefined
            ? []
            : hostCapabilityLabels(link.hostCapabilities, m)),
        ].join(" · ");
        return (
          <>
            <ListRow
              icon={LINK_SYMBOL}
              label={link.label}
              oneLine
              disabled={forgetting.has(link.environmentId)}
              {...(healthy ? { description: status } : { problem: status })}
              onPress={() => open(link, status)}
            />
            <View className="gap-1 px-4 pb-3">
              <Text textRole="footnote" className="text-foreground-muted">
                {facts}
              </Text>
              {link.tags?.length ? (
                <View className="flex-row flex-wrap gap-1.5">
                  {link.tags.map((tag) => (
                    <View key={tag} className="rounded-full border border-border px-2 py-0.5">
                      <Text textRole="footnote" className="text-foreground-muted">
                        {tag}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {canLinkBack ? (
                <View className="mt-2 flex-row">
                  <Button
                    label={gt`Link back…`}
                    size="compact"
                    tone="secondary"
                    disabled={forgetting.has(link.environmentId)}
                    onPress={() => setLinkingBack(link)}
                  />
                </View>
              ) : null}
            </View>
          </>
        );
      }
    }
  };

  // A machine that links to its short-lived VMs has thousands of links.
  return (
    <>
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 16,
          paddingBottom: Math.max(insets.bottom, 18) + 18 + screenInset,
        }}
        data={items}
        extraData={{
          nowMs,
          forgetting,
          presentations,
          sourceSupports,
          mayLinkBack,
          count: items.length,
        }}
        estimatedItemSize={112}
        recycleItems
        keyExtractor={(item) => (item.kind === "link" ? item.link.environmentId : item.kind)}
        renderItem={renderItem}
        ListFooterComponent={
          <Text textRole="footnote" className="px-4 pt-2 text-foreground-muted">
            {gt`Agents on ${{ environment: props.environmentLabel }} can work with threads there.`}
          </Text>
        }
      />
      {linkingBack === null ? null : (
        <LinkBackSheet
          sourceId={props.environmentId}
          sourceLabel={props.environmentLabel}
          link={linkingBack}
          onClose={() => setLinkingBack(null)}
        />
      )}
    </>
  );
}

type LinkBackResult = { readonly linked: boolean; readonly text: string };

/**
 * Links an already linked machine back to the one linking it, at its own access. This app makes
 * the link itself when it is connected to both; otherwise the linking environment asks the linked
 * one over their link. Either way the first link is left as it is.
 */
function LinkBackSheet(props: {
  readonly sourceId: EnvironmentId;
  readonly sourceLabel: string;
  readonly link: PeerLinkSummary;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { link, sourceId } = props;
  const peerId = link.environmentId;
  const names = { source: props.sourceLabel, target: link.label };
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LinkBackResult | null>(null);
  // Two taps can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const offers = useLinkBackOffers(sourceId, [peerId], true);
  const offer = offers.offerFor(peerId);
  const sourceConfig = useEnvironmentServerConfig(sourceId);
  const peerConfig = useEnvironmentServerConfig(peerId);
  const peerWritable = useEnvironmentScope(peerId, AuthAccessWriteScope);
  // The same list `useLinkBackOffers` reads, to tell a link back that is already there.
  const peerLinks = useEnvironmentQuery(
    peerConfig !== null && offersLinkedEnvironments(peerConfig) && peerWritable
      ? peerLinkEnvironment.list({ environmentId: peerId, input: {} })
      : null,
  );
  const alreadyLinked =
    peerLinks.data?.links.some(
      (candidate) => candidate.environmentId === sourceId && candidate.status !== "expired",
    ) === true;
  const serverAvailable = serverLinkBackAvailable({
    link,
    sourceSupports: sourceConfig?.environment.capabilities.peerReciprocalLink === true,
    targetSupports: peerConfig?.environment.capabilities.peerReciprocalLink,
  });
  const route =
    offer.kind === "offered" ? "client" : alreadyLinked ? null : serverAvailable ? "server" : null;
  const permitted = useAtomValue(
    peerLinkEnvironment.linkBack.permissionAtom(sourceId, { environmentId: peerId, access }),
  );
  const ready =
    route !== null &&
    (route !== "server" || permitted) &&
    offers.mintable.has(access) &&
    result?.linked !== true;
  const notice = alreadyLinked
    ? gt`${{ target: names.target }} already links back to ${{ source: names.source }}.`
    : route !== null
      ? null
      : offer.kind === "blocked"
        ? linkBackBlockLabel(offer.reason, names, m)
        : peerLinks.isPending
          ? gt`Checking whether ${{ target: names.target }} already links back…`
          : gt`Connect this app to ${{ target: names.target }} to link it back, or give this link full access so ${{ source: names.source }} can ask it.`;

  const submit = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setBusy(true);
    setResult(null);
    if (route === "client" && offers.source !== null) {
      const outcome = await linkBackFromTarget({ source: offers.source, targetId: peerId, access });
      setResult({
        linked: outcome.kind === "linked",
        text: linkBackOutcomeText(outcome, names, m),
      });
    } else {
      const asked = await runAtomCommand(
        appAtomRegistry,
        peerLinkEnvironment.linkBack,
        {
          environmentId: sourceId,
          input: {
            environmentId: peerId,
            access,
            ifUnlinked: true,
            ...(offers.source !== null && offers.source.urls.length > 0
              ? { urls: offers.source.urls }
              : {}),
          },
        },
        { reportFailure: false },
      );
      if (asked._tag === "Success") setResult(serverLinkBackOutcome(asked.value, names, m));
      else if (!isAtomCommandInterrupted(asked)) {
        const failure = squashAtomCommandFailure(asked);
        setResult({
          linked: false,
          text: gt`Could not link ${{ target: names.target }} back: ${{
            reason:
              failure instanceof Error
                ? (errorDisplayMessage(failure, m) ?? failure.message)
                : gt`Try again.`,
          }}`,
        });
      }
    }
    inFlight.current = false;
    setBusy(false);
  };

  return (
    <Sheet
      title={gt`Link ${{ target: names.target }} back`}
      onClose={props.onClose}
      // A link back that lands after a close would still link.
      dismissDisabled={busy}
    >
      <ScrollView
        nestedScrollEnabled
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            Agents on <Var>{names.target}</Var> can then work on <Var>{names.source}</Var> too. The
            link from <Var>{names.source}</Var> stays as it is.
          </T>
        </Text>
        {notice === null ? null : (
          <Text
            accessibilityLiveRegion="polite"
            className="font-sans text-sm leading-5 text-foreground-muted"
          >
            {notice}
          </Text>
        )}
        {route === null ? null : (
          <LinkBackAccessSection
            access={access}
            onAccessChange={setAccess}
            mintable={offers.mintable}
            disabled={busy || result?.linked === true}
          />
        )}
        {route === "server" ? (
          <Text className="font-sans text-xs text-foreground-muted">
            <T>
              <Var>{names.source}</Var> asks <Var>{names.target}</Var> over their link, with a
              pairing code it creates for this.
            </T>
          </Text>
        ) : null}
        {result === null ? null : (
          <Text
            accessibilityRole={result.linked ? undefined : "alert"}
            accessibilityLiveRegion="polite"
            className={
              result.linked
                ? "font-sans text-sm text-foreground"
                : "font-sans text-sm text-danger-foreground"
            }
          >
            {result.text}
          </Text>
        )}
        {route === null || result?.linked === true ? null : (
          <Button
            label={busy ? gt`Linking…` : gt`Link back`}
            disabled={busy || !ready}
            onPress={() => void submit()}
            tone="primary"
            fullWidth
          />
        )}
        <Button
          label={result?.linked === true ? gt`Done` : gt`Cancel`}
          tone="secondary"
          disabled={busy}
          onPress={props.onClose}
          fullWidth
        />
      </ScrollView>
    </Sheet>
  );
}
