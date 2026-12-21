import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isDurableSupported, loadOrCreateProofKey } from "./dpop";

const layerRelayDpopSigner = Layer.effect(
  ManagedRelay.ManagedRelayDpopSigner,
  Effect.map(ManagedRelay.ManagedRelayDpopSigner, (signer) => ({ ...signer, isDurableSupported })),
).pipe(
  Layer.provide(
    DpopProof.layerSigner({
      keyStore: "indexed-db",
      loadOrCreateKey: loadOrCreateProofKey(),
    }),
  ),
);

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({ relayUrl, clientId: RelayWebClientId }).pipe(
    Layer.provideMerge(layerRelayDpopSigner),
  );
