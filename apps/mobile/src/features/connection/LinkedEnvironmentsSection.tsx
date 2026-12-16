import { useGT, useMessages, plural, part, T, Var } from "gt-react-native";
import { RegistryContext } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { linkBackBlockLabel } from "@t3tools/client-runtime/link-batch";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useFocusEffect } from "@react-navigation/native";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useRef, useState } from "react";
import { AppState, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import {
  LINK_BACK_ACCESSES,
  linkBackFromTarget,
  peerLinkEnvironment,
  useLinkBackOffers,
} from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useMintableLinkAccess } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import { LINK_ACCESS_CHOICES, LinkBackAccessSection } from "../threads/LinkRequestCard";
import { hostCapabilityLabels, platformLabel } from "./hostCapabilities";
import { linkBackOutcomeText, serverLinkBackAvailable, serverLinkBackOutcome } from "./linkBack";

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  const { environments } = useEnvironments();
  const mintable = useMintableLinkAccess(props.environmentId);
  const [linkingBack, setLinkingBack] = useState<PeerLinkSummary | null>(null);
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
  if (!supported || links.error || !links.data || links.data.links.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  const sourceSupports = config?.environment.capabilities.peerReciprocalLink === true;
  const mayLinkBack = LINK_BACK_ACCESSES.some((access) => mintable.has(access));
  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Linked from ${{ environment: props.environmentLabel }}`}>
        {links.data.links.map((link) => {
          const health = peerLinkHealth(link, now);
          const status =
            health.kind === "expired"
              ? gt`Expired. Link it again with a new pairing code.`
              : health.kind === "unreachable"
                ? (health.detail ?? gt`Not answering right now.`)
                : health.kind === "failing"
                  ? health.detail
                  : health.expiresInDays !== null
                    ? gt`${plural(
                        { count: health.expiresInDays },
                        {
                          one: part`Expires in ${{ count: health.expiresInDays }} day`,
                          other: part`Expires in ${{ count: health.expiresInDays }} days`,
                        },
                      )}`
                    : gt`Reachable`;
          const access = LINK_ACCESS_CHOICES.find((choice) => choice.access === link.access);
          const facts = [
            access === undefined ? link.access : m(access.label),
            ...(link.platform === undefined ? [] : [platformLabel(link.platform)]),
          ].join(" · ");
          const capabilities =
            link.hostCapabilities === undefined
              ? []
              : hostCapabilityLabels(link.hostCapabilities, m);
          const peer = environments.find(
            (environment) => environment.environmentId === link.environmentId,
          );
          // Through this app when it is connected there; otherwise the linking environment asks.
          const canLinkBack =
            mayLinkBack &&
            health.kind !== "expired" &&
            (peer?.connection.phase === "connected" ||
              serverLinkBackAvailable({
                link,
                sourceSupports,
                targetSupports: peer?.serverConfig?.environment.capabilities.peerReciprocalLink,
              }));
          return (
            <View key={link.environmentId} className="gap-1 p-4">
              <Text className="text-base font-t3-bold text-foreground">{link.label}</Text>
              <Text
                className={
                  health.kind === "reachable" && health.expiresInDays === null
                    ? "text-xs text-foreground-muted"
                    : "text-xs text-danger-foreground"
                }
                numberOfLines={2}
              >
                {status}
              </Text>
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {facts}
              </Text>
              {capabilities.length > 0 ? (
                <Text className="text-xs text-foreground-muted">{capabilities.join(" · ")}</Text>
              ) : null}
              {link.tags !== undefined && link.tags.length > 0 ? (
                <View className="mt-1 flex-row flex-wrap gap-1.5">
                  {link.tags.map((tag) => (
                    <View key={tag} className="rounded-full border border-border px-2 py-0.5">
                      <Text className="text-xs text-foreground-muted">{tag}</Text>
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
                    onPress={() => setLinkingBack(link)}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </SettingsSection>
      {linkingBack === null ? null : (
        <LinkBackSheet
          sourceId={props.environmentId}
          sourceLabel={props.environmentLabel}
          link={linkingBack}
          onClose={() => setLinkingBack(null)}
        />
      )}
    </View>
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
  const ready = route !== null && offers.mintable.has(access) && result?.linked !== true;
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
