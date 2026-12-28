import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettings from "./serverSettings.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";

const layerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-secrets-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("keeps the handoff Git mirror private, and its token with the address it was for", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettings.ServerSettingsService;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const url = "https://mirror.test/git";
    const token = "mirror-token";
    const save = (change: { handoffGitMirrorUrl?: string; handoffGitMirrorToken?: string }) =>
      service
        .updateSettings(change)
        .pipe(
          Effect.map((settings) => [settings.handoffGitMirrorUrl, settings.handoffGitMirrorToken]),
        );

    expect(yield* save({ handoffGitMirrorUrl: url, handoffGitMirrorToken: token })).toEqual([
      url,
      token,
    ]);
    const settings = yield* service.getSettings;
    for (const secretReferences of [true, false]) {
      expect(
        ServerSettings.redactServerSettingsForClient(settings, { secretReferences }),
      ).toMatchObject({
        handoffGitMirrorUrl: SECRET_REDACTED,
        handoffGitMirrorToken: SECRET_REDACTED,
      });
    }
    expect(yield* fileSystem.readFileString(settingsPath)).not.toMatch(/mirror\.test|mirror-token/);

    // A client that saves what it was shown changes nothing.
    expect(
      yield* save({
        handoffGitMirrorUrl: SECRET_REDACTED,
        handoffGitMirrorToken: SECRET_REDACTED,
      }),
    ).toEqual([url, token]);
    // An address entered without its token never gets the saved one.
    const elsewhere = "https://elsewhere.test/git";
    expect(yield* save({ handoffGitMirrorUrl: elsewhere })).toEqual([elsewhere, ""]);
    expect(yield* save({ handoffGitMirrorUrl: url, handoffGitMirrorToken: token })).toEqual([
      url,
      token,
    ]);
    expect(
      yield* save({ handoffGitMirrorUrl: elsewhere, handoffGitMirrorToken: SECRET_REDACTED }),
    ).toEqual([elsewhere, ""]);
  }).pipe(Effect.provide(layerSettings)),
);
