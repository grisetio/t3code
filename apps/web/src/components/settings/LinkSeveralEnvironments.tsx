import {
  linkBatchBlockLabel,
  linkBatchCandidates,
  linkBatchFailureLabel,
  type LinkBatchOutcome,
  linkBatchSummary,
  linkListState,
  runLinkBatch,
} from "@t3tools/client-runtime/link-batch";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Result from "effect/Result";
import { T, useGT, useMessages, plural, part, n } from "gt-react";
import { useId, useRef, useState } from "react";

import { useEnvironments } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import {
  LINK_BACK_ACCESS,
  peerLinkEnvironment,
  useLinkableMachines,
  useLinkBackAccess,
  useLinkBackOffers,
  useLinkOnTarget,
} from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { LinkAccessPicker } from "./LinkAccessPicker";

const NO_MACHINES: ReadonlySet<EnvironmentId> = new Set();
const NO_OUTCOMES: ReadonlyMap<EnvironmentId, LinkBatchOutcome> = new Map();

export function LinkSeveralEnvironmentsAction({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        <T>Link several…</T>
      </Button>
      <LinkSeveralEnvironmentsDialog
        environmentId={environmentId}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

/**
 * Links the machines this app already reaches in one go. Each pairing code is
 * minted on its machine and passed straight to the linking environment; none
 * is ever held in state, shown, or logged.
 */
export function LinkSeveralEnvironmentsDialog({
  environmentId,
  open,
  onOpenChange,
  preset,
  presetOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Machines picked before the dialog opened. Those a batch cannot link stay unticked. */
  readonly preset?: ReadonlyArray<EnvironmentId>;
  /** Lists only the `preset` machines: they were picked for this link, not as a suggestion. */
  readonly presetOnly?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const sourceLabel = useEnvironments().environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.label;
  const known = useLinkableMachines(environmentId, open);
  const machines =
    presetOnly && preset !== undefined
      ? known.filter((machine) => preset.includes(machine.environmentId))
      : known;
  // The same shared list `useLinkableMachines` reads `linked` from.
  const links = useEnvironmentQuery(
    open ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const linksState = linkListState(links);
  const writable = useEnvironmentsWithScope(machines, AuthAccessWriteScope);
  const [selected, setSelected] = useState<ReadonlySet<EnvironmentId>>(() => new Set(preset));
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const [outcomes, setOutcomes] = useState(NO_OUTCOMES);
  const [linking, setLinking] = useState(NO_MACHINES);
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // The failure cause holds the request, and with it the code; keep it out of the console.
  const quiet = { reportFailure: false, reportDefect: false };
  const link = useAtomCommand(peerLinkEnvironment.linkInBatch, {
    label: "link several environments",
    ...quiet,
  });
  const linkOn = useLinkOnTarget();
  const backAccess = useLinkBackAccess(environmentId, access);
  const [alsoLinkBack, setAlsoLinkBack] = useState(false);
  const candidates = linkBatchCandidates(machines, writable, linksState);
  const selectable = candidates.flatMap(({ machine, blocked }) =>
    blocked === null && outcomes.get(machine.environmentId)?.kind !== "linked" ? [machine] : [],
  );
  const chosen = selectable.filter((machine) => selected.has(machine.environmentId));
  const linkBack = useLinkBackOffers(
    environmentId,
    selectable.map((machine) => machine.environmentId),
    open,
  );
  const canLinkBack = (machine: { readonly environmentId: EnvironmentId }) =>
    linkBack.offerFor(machine.environmentId).kind === "offered";
  const backOffered = linkBack.source !== null && selectable.some(canLinkBack);
  const targets = new Set(chosen.filter(canLinkBack).map((machine) => machine.environmentId));
  const wantsBack = alsoLinkBack && targets.size > 0;
  const ready = chosen.length > 0 && (!wantsBack || backAccess.allowed);
  const busy = linking.size > 0;
  const summary = linkBatchSummary(outcomes);
  const backFailed = [...outcomes.values()].filter(
    (outcome) => outcome.kind === "linked" && outcome.back?.kind === "failed",
  ).length;
  // Picked on the map, but only another machine's link names them: this app has no session there.
  const unlisted = (preset ?? []).filter(
    (id) => !candidates.some(({ machine }) => machine.environmentId === id),
  ).length;

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setSelected(NO_MACHINES);
      setOutcomes(NO_OUTCOMES);
      setAccess("approval-required");
      setAlsoLinkBack(false);
      backAccess.reset();
    }
  };
  const toggle = (id: EnvironmentId, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const submit = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setLinking(new Set(chosen.map((machine) => machine.environmentId)));
    const results = await runLinkBatch({
      machines: chosen,
      access,
      mint: mintPairingCodeOn,
      link: async (input) => {
        const result = await link({ environmentId, input });
        return result._tag === "Success"
          ? Result.succeed(result.value)
          : Result.fail(squashAtomCommandFailure(result));
      },
      ...(wantsBack && linkBack.source !== null && backAccess.value !== null
        ? {
            back: {
              source: linkBack.source,
              targets,
              access: backAccess.value,
              // A mixed batch must protect every capable target. Older servers ignore the flag.
              ifUnlinked: true,
              link: linkOn,
            },
          }
        : {}),
      refreshLinks: links.refresh,
      onOutcome: (id, outcome) => {
        setOutcomes((current) => new Map(current).set(id, outcome));
        setLinking((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      },
    });
    inFlight.current = false;
    setLinking(NO_MACHINES);
    // What failed stays picked, so linking again retries only those.
    setSelected(new Set(linkBatchSummary(results).failed));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        handleOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {sourceLabel === undefined
              ? gt`Link several environments`
              : gt`Link several machines from ${{ source: sourceLabel }}`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Agents here can then launch, message and wait on threads on each machine you pick.
              Each appears under Clients in that machine's Sharing & access, where it can be
              revoked.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {presetOnly ? (
                  <T>This app is not connected to any of the machines you picked.</T>
                ) : (
                  <T>This app knows no other machines. Add them under Environments first.</T>
                )}
              </p>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Machines</T>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={busy || selectable.length === 0}
                    onClick={() =>
                      setSelected(
                        chosen.length === selectable.length
                          ? NO_MACHINES
                          : new Set(selectable.map((machine) => machine.environmentId)),
                      )
                    }
                  >
                    {chosen.length === selectable.length && selectable.length > 0
                      ? gt`Select none`
                      : gt`Select all`}
                  </Button>
                </div>
                {linksState === "loaded" ? null : (
                  <div
                    role="status"
                    className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                  >
                    {linksState === "loading" ? (
                      <T>Checking which machines are already linked…</T>
                    ) : (
                      <>
                        <span className="text-destructive">
                          {gt`Could not check which machines are already linked, so none can be picked: ${{ error: links.error ?? "" }}`}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={links.isPending}
                          onClick={links.refresh}
                        >
                          <T>Retry</T>
                        </Button>
                      </>
                    )}
                  </div>
                )}
                <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
                  {candidates.map(({ machine, blocked }) => {
                    const id = machine.environmentId;
                    const outcome = outcomes.get(id);
                    const available = blocked === null && outcome?.kind !== "linked";
                    const back = outcome?.kind === "linked" ? outcome.back : undefined;
                    const status = linking.has(id)
                      ? gt`Linking…`
                      : outcome?.kind === "linked"
                        ? back?.kind === "linked"
                          ? gt({
                              context:
                                "status of a machine that was just linked in both directions",
                            })`Linked both ways`
                          : back?.kind === "failed"
                            ? gt({
                                context:
                                  "status of a machine: the link to it was made, the link back from it failed",
                              })`Linked one way`
                            : gt({ context: "status of a machine that was just linked" })`Linked`
                        : outcome?.kind === "failed"
                          ? linkBatchFailureLabel(outcome.failure, m)
                          : blocked === null
                            ? null
                            : linkBatchBlockLabel(blocked, m);
                    return (
                      <li key={id}>
                        <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm has-data-disabled:cursor-default">
                          <Checkbox
                            checked={available && selected.has(id)}
                            disabled={busy || !available}
                            onCheckedChange={(checked) => toggle(id, checked)}
                          />
                          <EnvironmentMachineIcon
                            kind={machine.machine}
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 flex-1">
                            <span dir="auto" className="block truncate font-medium">
                              {machine.label}
                            </span>
                            {outcome?.kind === "failed" && outcome.detail !== null ? (
                              <span className="block text-xs text-destructive">
                                {outcome.detail}
                              </span>
                            ) : null}
                            {back?.kind === "failed" ? (
                              <span className="block text-xs text-destructive">
                                {gt`Could not link back: ${{ reason: back.detail ?? linkBatchFailureLabel(back.failure, m) }}`}
                              </span>
                            ) : null}
                          </span>
                          {status === null ? null : (
                            <span
                              className={
                                outcome?.kind === "failed" || back?.kind === "failed"
                                  ? "shrink-0 text-xs text-destructive"
                                  : "shrink-0 text-xs text-muted-foreground"
                              }
                            >
                              {status}
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {unlisted > 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`${plural(
                  { count: unlisted },
                  {
                    one: part`${n} machine needs a pairing code, so it is not listed.`,
                    other: part`${n} machines need a pairing code, so they are not listed.`,
                  },
                )}`}
              </p>
            ) : null}
            {outcomes.size > 0 && !busy ? (
              <p role="status" className="text-xs text-muted-foreground">
                {summary.failed.length === 0
                  ? gt`${plural(
                      { linked: summary.linked },
                      {
                        one: part`Linked ${n} machine.`,
                        other: part`Linked ${n} machines.`,
                      },
                    )}`
                  : gt`Linked ${{ linked: summary.linked }} of ${{ total: outcomes.size }}. The ones that failed stay selected, so you can try them again.`}
                {backFailed > 0
                  ? ` ${gt`${plural(
                      { count: backFailed },
                      {
                        one: part`${n} machine could not link back.`,
                        other: part`${n} machines could not link back.`,
                      },
                    )}`}`
                  : null}
              </p>
            ) : null}
            <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
            {backOffered && sourceLabel !== undefined ? (
              <AlsoLinkBack
                source={sourceLabel}
                oneWayOnly={chosen.length - targets.size}
                checked={alsoLinkBack}
                onCheckedChange={setAlsoLinkBack}
                picker={backAccess}
                disabled={busy}
              />
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            {outcomes.size > 0 ? gt`Done` : gt`Cancel`}
          </DialogClose>
          {outcomes.size > 0 && !busy && chosen.length === 0 ? null : (
            <Button form={formId} type="submit" disabled={busy || !ready}>
              {busy
                ? gt`Linking…`
                : gt`${plural(
                    { count: chosen.length },
                    {
                      one: part`Link ${n} machine`,
                      other: part`Link ${n} machines`,
                    },
                  )}`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type BackPicker = ReturnType<typeof useLinkBackAccess>;

export function LinkBackAccessPicker({
  picker,
  source,
  disabled,
}: {
  readonly picker: BackPicker;
  readonly source: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const labelId = useId();
  const selected = picker.value === null ? null : accessConfig[picker.value];
  return (
    <div className="space-y-1.5">
      <span id={labelId} className="block text-xs font-medium">
        {gt`Access on ${{ source }}`}
      </span>
      <Select
        value={picker.value}
        disabled={disabled}
        onValueChange={(value) => {
          if (value !== null) picker.onChange(value);
        }}
      >
        <SelectTrigger aria-labelledby={labelId}>
          <SelectValue placeholder={gt`Choose access`}>
            {selected === null ? null : (
              <span className="flex items-center gap-2">
                <selected.icon aria-hidden className="size-4" />
                {m(selected.label)}
              </span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {LINK_BACK_ACCESS.map((level) => (
            <SelectItem key={level} value={level}>
              {m(accessConfig[level].label)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {selected === null ? null : picker.allowed ? (
        <p className="text-xs text-muted-foreground">{m(selected.description)}</p>
      ) : (
        <p role="alert" className="text-xs text-destructive">
          {gt`Your session on ${{ source }} cannot grant this level of access.`}
        </p>
      )}
    </div>
  );
}

export function AlsoLinkBack({
  source,
  target,
  checked,
  onCheckedChange,
  picker,
  disabled,
  oneWayOnly = 0,
}: {
  readonly source: string;
  readonly target?: string;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly picker: BackPicker;
  readonly disabled: boolean;
  readonly oneWayOnly?: number;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2.5">
      <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
        <Checkbox checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
        <span className="min-w-0 space-y-0.5">
          <span className="block font-medium text-foreground">
            {target === undefined
              ? gt`Also link each machine back to ${{ source }}`
              : gt`Also link ${{ target }} back to ${{ source }}`}
          </span>
          <span className="block text-xs text-muted-foreground">
            {target === undefined
              ? gt`Agents there can then work on ${{ source }} too.`
              : gt`Agents on ${{ target }} can then work on ${{ source }} too.`}
            {checked && oneWayOnly > 0
              ? ` ${gt`${plural(
                  { count: oneWayOnly },
                  {
                    one: part`${n} machine stays one-way.`,
                    other: part`${n} machines stay one-way.`,
                  },
                )}`}`
              : null}
          </span>
        </span>
      </label>
      {checked ? (
        <LinkBackAccessPicker picker={picker} source={source} disabled={disabled} />
      ) : null}
    </div>
  );
}
