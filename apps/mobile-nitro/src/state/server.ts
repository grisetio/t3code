import { useAtomValue } from "@effect/atom-react";
import {
  createOutdatedServerDescriptionCommand,
  createOutdatedServerUpdateCommand,
} from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { canMintLinkAccess } from "@t3tools/client-runtime/link-batch";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import {
  createEnvironmentSessionAtoms,
  sessionDeniesScope,
} from "@t3tools/client-runtime/state/session";
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthMcpClientAccess,
  type AuthSessionState,
  type EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { connectionAtomRuntime, serverConfigOptions } from "../connection/runtime.ts";
import { appAtomRegistry } from "./registry.ts";

export const environmentSession = createEnvironmentSessionAtoms(connectionAtomRuntime);

/**
 * Each environment's live server config: providers with their model catalogs (on demand covers
 * only slash commands and skills), usage limits and the shared settings such as model favorites.
 */
export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  ...serverConfigOptions,
  omitRefreshedProviders: true,
});

export const describeOutdatedServer = createOutdatedServerDescriptionCommand(connectionAtomRuntime);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);

/** Whether the host has answered and grants this session `scope`. */
export function sessionHasScope(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
  scope: AuthEnvironmentScope,
): boolean {
  const session = AsyncResult.getOrElse(result, () => null);
  return result._tag !== "Failure" && session !== null && sessionGrantsScope(session, scope);
}

export function readEnvironmentScope(
  environmentId: EnvironmentId,
  scope: AuthEnvironmentScope,
): boolean {
  return sessionHasScope(
    appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
    scope,
  );
}

const NO_SESSION_STATE_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>()).pipe(
  Atom.withLabel("nitro:session-state:none"),
);

/** Whether this session holds `scope` on the environment; false until the host answers. */
export function useEnvironmentScope(
  environmentId: EnvironmentId | null,
  scope: AuthEnvironmentScope,
): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
    (result) => sessionHasScope(result, scope),
  );
}

/** Unlike `!useEnvironmentScope`, stays false until the host has answered without the scope. */
export function useEnvironmentScopeDenied(
  environmentId: EnvironmentId | null,
  scope: AuthEnvironmentScope,
): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
    (result) => sessionDeniesScope(result, scope),
  );
}

/** The link access levels this session on `environmentId` may mint a pairing code for. */
export function useMintableLinkAccess(
  environmentId: EnvironmentId | null,
): ReadonlySet<AuthMcpClientAccess> {
  // Selected as a string: every revalidation emits a new result.
  const key = useAtomValue(
    environmentId === null
      ? NO_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
    (result) => {
      const session = AsyncResult.getOrElse(result, () => null);
      if (result._tag === "Failure" || session === null) return "";
      const holds = (scope: AuthEnvironmentScope) => sessionGrantsScope(session, scope);
      return AuthMcpClientAccess.literals
        .filter((access) => canMintLinkAccess(holds, access))
        .join(",");
    },
  );
  return useMemo(() => new Set(key === "" ? [] : (key.split(",") as AuthMcpClientAccess[])), [key]);
}

/** The environments, `\n`-joined, where the session holds `access:write`. */
const writableEnvironmentsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key === ""
      ? ""
      : key
          .split("\n")
          .filter((id) =>
            sessionHasScope(
              get(environmentSession.sessionStateAtom(id as EnvironmentId)),
              AuthAccessWriteScope,
            ),
          )
          .join("\n"),
  ).pipe(Atom.withLabel(`nitro:session:writable:${key}`)),
);

/** Which of `environmentIds` this session may create links on (`access:write`). */
export function useWritableEnvironments(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlySet<EnvironmentId> {
  const key = useAtomValue(writableEnvironmentsAtom(environmentIds.join("\n")));
  return useMemo(() => new Set(key === "" ? [] : (key.split("\n") as EnvironmentId[])), [key]);
}
