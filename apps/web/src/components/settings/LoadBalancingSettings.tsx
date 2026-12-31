import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import type { EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const preferences = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

const summaryLabels = {
  100: ({ environment }: { environment: string }) => msg`${{ environment }} prefer`,
  25: ({ environment }: { environment: string }) => msg`${{ environment }} less often`,
  0: ({ environment }: { environment: string }) => msg`${{ environment }} manual only`,
} as const;

type LoadPreference = (typeof preferences)[number]["value"];

function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

function summarizeLoadPreferences(
  environments: ReadonlyArray<Pick<EnvironmentPresentation, "environmentId" | "label">>,
  weights: Readonly<Record<string, number>>,
  resolve: MessageResolver,
): string | null {
  const parts = environments.flatMap((environment) => {
    const preference = loadPreferenceForWeight(weights[environment.environmentId]);
    return preference === 50
      ? []
      : [resolve(summaryLabels[preference]({ environment: environment.label }))];
  });
  return parts.length === 0 ? null : parts.join(" · ");
}

/** A machine whose host arbiter holds new runs back, and the way to take that away from it. */
function DrainingMachineRow({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const status = useEnvironmentQuery(serverEnvironment.arbiterStatus({ environmentId, input: {} }));
  const reopen = useAtomCommand(serverEnvironment.reopenArbiter, { reportFailure: false });
  const canReopen = useAtomValue(serverEnvironment.reopenArbiter.permissionAtom(environmentId));
  const [confirming, setConfirming] = useState(false);
  const [reopening, setReopening] = useState(false);
  const confirm = async () => {
    setConfirming(false);
    setReopening(true);
    const result = await reopen({ environmentId, input: { confirmRelinquishArbiter: true } });
    setReopening(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Could not reopen ${{ environment: label }}`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    });
  };
  // While only the arbiter's own status reports the drain, there is nothing here to reopen.
  const closedHere = status.data?.state === "closed";
  const activeTurns = status.data?.activeTurns ?? 0;
  return (
    <SettingsRow
      title={gt`${{ environment: label }} is not starting new runs`}
      description={
        activeTurns > 0
          ? gt`${plural(
              { count: activeTurns },
              {
                one: part`Its host arbiter paused it. ${{ count: activeTurns }} run is still finishing. New messages wait until it reopens.`,
                other: part`Its host arbiter paused it. ${{ count: activeTurns }} runs are still finishing. New messages wait until it reopens.`,
              },
            )}`
          : gt`Its host arbiter paused it. New messages wait until it reopens.`
      }
      control={
        closedHere && canReopen ? (
          <>
            <Button
              variant="outline"
              size="xs"
              disabled={reopening}
              onClick={() => setConfirming(true)}
            >
              {reopening ? gt`Reopening…` : gt`Reopen`}
            </Button>
            <AlertDialog open={confirming} onOpenChange={setConfirming}>
              <AlertDialogPopup>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    <T>
                      Reopen <Var>{label}</Var>?
                    </T>
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    <T>
                      The host arbiter paused this machine and may still be using its memory.
                      Reopening takes control away from the arbiter and starts every waiting run,
                      which can run the machine out of memory. Reopen it only if the arbiter is
                      stuck or gone.
                    </T>
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose render={<Button variant="outline" />}>
                    <T>Cancel</T>
                  </AlertDialogClose>
                  <Button variant="destructive" onClick={() => void confirm()}>
                    <T>Reopen anyway</T>
                  </Button>
                </AlertDialogFooter>
              </AlertDialogPopup>
            </AlertDialog>
          </>
        ) : null
      }
    />
  );
}

export function LoadBalancingSettings({
  environments,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const draining = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.arbiterAdmission?.draining === true,
  );
  return (
    <>
      {draining.length > 0 ? (
        <SettingsSection title={gt`Paused machines`}>
          {draining.map(({ environmentId, label }) => (
            <DrainingMachineRow key={environmentId} environmentId={environmentId} label={label} />
          ))}
        </SettingsSection>
      ) : null}
      {environments.length > 1 ? <LoadPreferences environments={environments} /> : null}
    </>
  );
}

function LoadPreferences({
  environments,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const settings = useClientSettings((current) => ({
    loadBalancingEnabled: current.loadBalancingEnabled,
    loadBalancingWeights: current.loadBalancingWeights,
  }));
  const settingsHydrated = useClientSettingsHydrated();
  const gt = useGT();
  const m = useMessages();
  const items = preferences.map((entry) => ({ ...entry, label: m(entry.label) }));
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings);
  const saveWeight = (environmentId: EnvironmentId, weight: LoadPreference) => {
    const loadBalancingWeights = { ...settings.loadBalancingWeights, [environmentId]: weight };
    updateClientSettings({ loadBalancingWeights });
    // An agent that picks a machine asks its own server, which reads the weights saved there.
    for (const server of environments) {
      if (
        server.connection.phase === "connected" &&
        server.serverConfig?.environment.capabilities.serverAutoRouter === true &&
        writable.has(server.environmentId)
      ) {
        void updateServerSettings({
          environmentId: server.environmentId,
          input: { patch: { loadBalancingWeights } },
        });
      }
    }
  };

  const { id, title } = searchableSetting("load-balancing");
  return (
    <FoldedSettingsSection
      id={id}
      title={title}
      summary={
        settings.loadBalancingEnabled
          ? summarizeLoadPreferences(environments, settings.loadBalancingWeights, m)
          : gt({ context: "load balancing is turned off" })`Off`
      }
      control={
        <Switch
          aria-label={gt`Automatically balance load`}
          checked={settings.loadBalancingEnabled}
          disabled={!settingsHydrated}
          onCheckedChange={(loadBalancingEnabled) => updateClientSettings({ loadBalancingEnabled })}
        />
      }
    >
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          New threads in shared projects start on the machine with the most free CPU and memory,
          weighted by each machine's preference. A linked machine without the project clones it when
          you send. Agents that choose a machine use the same preferences.
        </T>
      </p>
      {environments.map((environment) => (
        <EnvironmentRow
          key={environment.environmentId}
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          label={environment.label}
          subtitle={<EnvironmentTransportLabel environment={environment} />}
        >
          <Select
            items={items}
            value={loadPreferenceForWeight(
              settings.loadBalancingWeights[environment.environmentId],
            )}
            disabled={!settingsHydrated || !settings.loadBalancingEnabled}
            onValueChange={(value) => {
              if (value !== null) saveWeight(environment.environmentId, value);
            }}
          >
            <SelectTrigger
              size="xs"
              className="w-32"
              aria-label={gt`${{ environment: environment.label }} load preference`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {items.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </EnvironmentRow>
      ))}
    </FoldedSettingsSection>
  );
}
