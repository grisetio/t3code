import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  normalizeEnvironmentTags,
  parseEnvironmentTagInput,
  type ExecutionEnvironmentPlatform,
  type HostCapabilities,
} from "@t3tools/contracts/environment";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ServerConfig } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentScope } from "~/state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface EnvironmentTagsTarget {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: Pick<ServerConfig, "environment" | "settings" | "managedPolicy"> | null;
}

function EnvironmentTagsForm({
  target,
  onSaveStart,
}: {
  readonly target: EnvironmentTagsTarget;
  readonly onSaveStart: () => () => void;
}) {
  const gt = useGT();
  const id = useId();
  const { environmentId, serverConfig } = target;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = serverConfig?.managedPolicy;
  const blocked =
    serverConfig === null
      ? gt`Connect to this environment to edit its tags.`
      : serverConfig.environment.capabilities.environmentTags !== true
        ? gt`Update T3 Code on this environment to edit its tags.`
        : !canWriteSettings
          ? gt`Your session on this environment cannot change its settings.`
          : policy && isManagedSettingPath(policy, "environmentTags")
            ? gt`Managed by ${{ organization: policy.organization }}.`
            : null;
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saved = serverConfig?.settings.environmentTags?.join(", ") ?? "";
  const text = draft ?? saved;
  const parsed = parseEnvironmentTagInput(text);
  const tags = normalizeEnvironmentTags(parsed.tags);
  const invalid =
    parsed.invalid.length > 0
      ? gt`Invalid tag “${{ tag: parsed.invalid[0] }}”. Start with a letter or number. Use up to 32 letters, numbers, periods, underscores or hyphens.`
      : parsed.tags.length > tags.length
        ? gt`Use up to 16 tags.`
        : null;
  const canSave = !saving && blocked === null && invalid === null && tags.join(", ") !== saved;
  const change = (value: string) => setDraft(value === saved ? null : value);
  const save = async () => {
    if (!canSave) return;
    const onDone = onSaveStart();
    setSaving(true);
    const success = await new Promise<boolean>((resolve) =>
      updateSettings(
        { environmentTags: tags },
        { onSaved: () => resolve(true), onFailed: () => resolve(false) },
      ),
    );
    setSaving(false);
    if (success) onDone();
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Environment tags</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-1.5">
          <Label htmlFor={id}>
            <T>Tags</T>
          </Label>
          <Input
            id={id}
            value={text}
            onChange={(event) => change(event.target.value)}
            placeholder={gt`For example, ${{ examples: "attended, gpu-box" }}`}
            disabled={saving || blocked !== null}
            aria-invalid={invalid !== null}
            aria-describedby={`${id}-hint`}
            autoFocus
            spellCheck={false}
            autoCapitalize="none"
          />
          <p id={`${id}-hint`} className="text-xs text-muted-foreground">
            {blocked ??
              gt`Tags help agents choose this machine. Separate tags with commas or spaces. Tags are saved in lowercase.`}
          </p>
          {invalid !== null ? (
            <p role="alert" className="text-xs break-words text-destructive">
              {invalid}
            </p>
          ) : null}
          {tags.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <Button
                  key={tag}
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={saving || blocked !== null}
                  aria-label={gt`Remove tag ${{ tag }}`}
                  onClick={() =>
                    change(
                      [...parsed.tags.filter((entry) => entry !== tag), ...parsed.invalid].join(
                        ", ",
                      ),
                    )
                  }
                >
                  {tag}
                  <XIcon aria-hidden />
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function EnvironmentTagsDialog({
  open,
  onOpenChange,
  target,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: EnvironmentTagsTarget;
}) {
  const openingRef = useRef(0);
  const handleOpenChange = (nextOpen: boolean) => {
    openingRef.current += 1;
    onOpenChange(nextOpen);
  };
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-md">
        <EnvironmentTagsForm
          target={target}
          onSaveStart={() => {
            const opening = openingRef.current;
            return () => {
              if (openingRef.current === opening) handleOpenChange(false);
            };
          }}
        />
      </DialogPopup>
    </Dialog>
  );
}

const platformNames = { darwin: "macOS", linux: "Linux", windows: "Windows", unknown: "" };
const capabilityNames = {
  kvm: "KVM",
  "apple-virtualization": "Apple Virt",
  "hyper-v": "Hyper-V",
  wsl2: "WSL 2",
  "apple-silicon": "Apple Silicon",
  cuda: "CUDA",
  rocm: "ROCm",
  vulkan: "Vulkan",
  metal: "Metal",
  directx: "DirectX",
  docker: "Docker",
  podman: "Podman",
  nix: "Nix",
  colima: "Colima",
  orbstack: "OrbStack",
  lima: "Lima",
  systemd: "systemd",
};

function MetadataBadges({
  labels,
  tags = false,
  compact = false,
}: {
  readonly labels: ReadonlyArray<string>;
  readonly tags?: boolean;
  readonly compact?: boolean;
}) {
  const visible = compact ? labels.slice(0, 3) : labels;
  const variant = tags ? "outline" : "secondary";
  return (
    <>
      {visible.map((label) => (
        <Badge key={label} size="sm" variant={variant}>
          <SharedTooltipTrigger
            label={label}
            render={<span className="max-w-40 truncate">{label}</span>}
          />
        </Badge>
      ))}
      {labels.length > visible.length ? (
        <SharedTooltipTrigger
          label={labels.slice(visible.length).join(", ")}
          render={
            <Badge size="sm" variant={variant}>
              +{labels.length - visible.length}
            </Badge>
          }
        />
      ) : null}
    </>
  );
}

export function EnvironmentMetadata({
  platform,
  hostCapabilities: host,
  tags = [],
  details = false,
  compact = false,
}: {
  readonly platform?: ExecutionEnvironmentPlatform | undefined;
  readonly hostCapabilities?: HostCapabilities | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly details?: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const system = platform
    ? [platformNames[platform.os], platform.arch === "other" ? "" : platform.arch]
        .filter(Boolean)
        .join(" · ")
    : "";
  const capabilities = [
    ...(host?.guiSession ? ["GUI"] : []),
    ...new Set(
      [...(host?.virtualization ?? []), ...(host?.gpu ?? []), ...(host?.runtimes ?? [])].map(
        (name) => capabilityNames[name],
      ),
    ),
    ...(host?.deviceApproval === "enrolled"
      ? [gt`Device approval`]
      : host?.deviceApproval === "installed"
        ? [gt`Device approval installed`]
        : []),
  ];
  if (!system && capabilities.length === 0 && tags.length === 0) return null;
  if (details) {
    return (
      <>
        {system ? (
          <>
            <dt className="text-muted-foreground">
              <T>Platform</T>
            </dt>
            <dd>{system}</dd>
          </>
        ) : null}
        {capabilities.length > 0 ? (
          <>
            <dt className="text-muted-foreground">
              <T>Capabilities</T>
            </dt>
            <dd className="flex min-w-0 flex-wrap gap-1">
              <MetadataBadges labels={capabilities} />
            </dd>
          </>
        ) : null}
        {tags.length > 0 ? (
          <>
            <dt className="text-muted-foreground">
              <T>Tags</T>
            </dt>
            <dd className="flex min-w-0 flex-wrap gap-1">
              <MetadataBadges labels={tags} tags />
            </dd>
          </>
        ) : null}
      </>
    );
  }
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {system ? <span className="mr-1">{system}</span> : null}
      <MetadataBadges labels={capabilities} compact={compact} />
      <MetadataBadges labels={tags} tags compact={compact} />
    </div>
  );
}
