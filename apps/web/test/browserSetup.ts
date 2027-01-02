import { beforeEach } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. A platform passkey authenticator, replacing any previous one. */
    addVirtualAuthenticator: (options?: {
      /** Makes passkeys that can sync, as Google Password Manager or iCloud Keychain do. */
      readonly backupEligible?: boolean;
    }) => Promise<void>;
    setVirtualAuthenticator: (options: {
      /** False fails user verification, as cancelling the prompt does. */
      readonly userVerified?: boolean;
      /** False leaves every request waiting for a touch that never comes. */
      readonly presence?: boolean;
    }) => Promise<void>;
    /** How many passkeys the virtual authenticator still holds. */
    virtualPasskeyCount: () => Promise<number>;
    removeVirtualAuthenticator: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, without releasing. */
    pointerDown: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button. */
    pointerUp: () => Promise<void>;
    /** Defined in vite.config.ts. Turns the wheel where the mouse is. */
    pointerWheel: (deltaY: number) => Promise<void>;
  }
}

// Files in one browser session share an origin, so storage a previous file persisted (a collapsed
// sidebar folder, say, or a cached server config) would seed this file's stores when they load.
// Setup runs before those imports.
localStorage.clear();
sessionStorage.clear();
await Promise.all(
  (await indexedDB.databases()).map(
    ({ name }) =>
      new Promise<void>((resolve, reject) => {
        if (name === undefined) return resolve();
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  ),
);

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await commands.resetPointer();
});

// The app initializes GT at startup; components using its hooks need the same here.
await import("../src/i18n/initializeI18n");
