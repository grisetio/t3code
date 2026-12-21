let pending:
  | { readonly rejectedToken: string | undefined; readonly promise: Promise<string> }
  | undefined;

function requestDesktopPrimaryBearerToken(rejectedToken?: string): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (!bridge) return Promise.resolve(null);
  if (pending && (rejectedToken === undefined || pending.rejectedToken === rejectedToken)) {
    return pending.promise;
  }
  const request =
    rejectedToken === undefined
      ? bridge.getLocalEnvironmentBearerToken()
      : bridge.getLocalEnvironmentBearerToken({ rejectedToken });
  const promise = request.finally(() => {
    if (pending?.promise === promise) pending = undefined;
  });
  pending = { rejectedToken, promise };
  return promise;
}

export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  return requestDesktopPrimaryBearerToken();
}

export function refreshDesktopPrimaryBearerToken(rejectedToken: string): Promise<string | null> {
  return requestDesktopPrimaryBearerToken(rejectedToken);
}

export function __resetDesktopPrimaryAuthForTests(): void {
  pending = undefined;
}
