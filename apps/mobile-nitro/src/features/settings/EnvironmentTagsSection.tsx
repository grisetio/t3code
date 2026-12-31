import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { parseEnvironmentTagInput } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { msg } from "gt-i18n";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useState } from "react";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TextBlock, SETTINGS_SECTION_GAP } from "./controls.tsx";
import { hostCapabilityLabels } from "./hostCapabilities.ts";
import { useEnvironmentPage } from "./environmentPage.ts";

const MAX_ENVIRONMENT_TAGS = 16;
const TAG_PLACEHOLDER = "gpu, home-lab";

/**
 * The labels agents pick this machine by, such as `gpu` or `home-lab`. Editable by a session
 * that writes settings, unless managed policy locks them.
 */
export function EnvironmentTagsSection() {
  const { presentation, access } = useEnvironmentPage();
  const { environmentId } = presentation.entry.target;
  const theme = useTheme();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const [draft, setDraft] = useState<{ readonly over: string; readonly text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!access.connected || config?.environment.capabilities.environmentTags !== true) return null;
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
      <View layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
        <GroupedSection title={m(msg("Tags"))} footer={footer}>
          <TextBlock lines={[saved]} />
        </GroupedSection>
      </View>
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
      environmentId,
      input: { patch: { environmentTags: tags } },
    });
    setSaving(false);
    setError(result._tag === "Success" ? null : atomCommandFailureMessage(result, mNow));
    if (result._tag === "Success") setDraft(null);
  };
  return (
    <View layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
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
    </View>
  );
}

/** What the host reports about itself, such as a GUI session or a GPU. Read-only. */
export function HostCapabilitiesSection() {
  const { presentation, access } = useEnvironmentPage();
  const { environmentId } = presentation.entry.target;
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const labels =
    config?.hostCapabilities === undefined ? [] : hostCapabilityLabels(config.hostCapabilities, m);
  if (!access.connected || labels.length === 0) return null;
  return (
    <View layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
      <GroupedSection title={m(msg("Host"))}>
        <TextBlock lines={labels} />
      </GroupedSection>
    </View>
  );
}
