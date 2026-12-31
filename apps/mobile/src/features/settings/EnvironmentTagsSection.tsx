import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { parseEnvironmentTagInput } from "@t3tools/contracts/environment";
import { type ServerConfig } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { hostCapabilityLabels } from "../connection/hostCapabilities";
import { SettingsSection } from "./components/SettingsSection";

const ENVIRONMENT_TAGS_MAX_COUNT = 16;

/** The tags agents pick this environment by, edited as one comma or space separated line. */
export function EnvironmentTagsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly config: Pick<ServerConfig, "settings" | "managedPolicy">;
}) {
  const gt = useGT();
  const m = useMessages();
  const { config } = props;
  const writable = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const policy = config.managedPolicy;
  const managed = isManagedSettingPath(policy, "environmentTags");
  const saved = config.settings.environmentTags;
  const savedText = saved.join(", ");
  // Kept with the tags it was typed over, so a change from elsewhere shows once saved here.
  const [draft, setDraft] = useState<{ readonly over: string; readonly text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment tags update",
    reportFailure: false,
  });
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const editable = writable && canUpdate && !managed;
  const text = draft !== null && draft.over === savedText ? draft.text : savedText;
  const parsed = parseEnvironmentTagInput(text);
  const tooMany = parsed.tags.length > ENVIRONMENT_TAGS_MAX_COUNT;
  const changed = parsed.tags.join("\n") !== saved.join("\n");
  const valid = parsed.invalid.length === 0 && !tooMany;

  const save = async () => {
    if (inFlight.current || !editable || !valid || !changed) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    const result = await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { environmentTags: parsed.tags } },
    });
    inFlight.current = false;
    setSaving(false);
    if (result._tag === "Success") setDraft(null);
    else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`The action could not be completed. Try again.`,
      );
    }
  };

  return (
    <SettingsSection
      title={gt`Tags`}
      footer={
        managed
          ? gt`Managed by ${{ organization: policy?.organization }}.`
          : gt`Agents pick a machine by its tags, such as gpu or home-lab.`
      }
    >
      <View className="gap-2 p-4">
        {editable ? (
          <TextInput
            accessibilityLabel={gt`Tags`}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example tags are literal values
            placeholder="gpu, home-lab"
            value={text}
            onChangeText={(next) => setDraft({ over: savedText, text: next })}
            editable={!saving}
            autoCorrect={false}
            autoCapitalize="none"
            spellCheck={false}
            onSubmitEditing={() => void save()}
          />
        ) : (
          <Text className="text-base text-foreground">
            {saved.length > 0 ? savedText : gt`No tags`}
          </Text>
        )}
        {editable && parsed.invalid.length > 0 ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
            {gt`Not valid tags: ${{ tags: parsed.invalid.join(", ") }}. Use lowercase letters, numbers, dots, dashes and underscores, up to 32 characters, starting with a letter or number.`}
          </Text>
        ) : null}
        {editable && tooMany ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
            {gt`Up to 16 tags.`}
          </Text>
        ) : null}
        {!writable && !managed ? (
          <Text className="text-sm text-foreground-muted">
            {gt`This connection cannot change this environment's settings.`}
          </Text>
        ) : null}
        {error === null ? null : (
          <Text selectable className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
        {editable && changed ? (
          <View className="flex-row justify-end">
            <Button
              label={saving ? gt`Saving…` : gt`Save tags`}
              size="compact"
              tone="primary"
              disabled={saving || !valid}
              onPress={() => void save()}
            />
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}

/** What the server detects about its machine, read-only. */
export function HostCapabilitiesSection(props: {
  readonly config: Pick<ServerConfig, "hostCapabilities">;
}) {
  const gt = useGT();
  const m = useMessages();
  const capabilities = props.config.hostCapabilities;
  const labels = capabilities === undefined ? [] : hostCapabilityLabels(capabilities, m);
  if (labels.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Host`}
      footer={gt`Detected on this machine. Agents use it to choose where to run work.`}
    >
      <View className="flex-row flex-wrap gap-2 p-4">
        {labels.map((label) => (
          <View key={label} className="rounded-full border border-border px-2.5 py-1">
            <Text className="text-sm text-foreground-muted">{label}</Text>
          </View>
        ))}
      </View>
    </SettingsSection>
  );
}
