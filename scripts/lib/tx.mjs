// Send @solana/kit instructions to the fork and return the signature, error and logs.
// Polls signature status instead of using websockets, so it only needs the HTTP RPC.

import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit';

export function makeRpc(url) {
  return createSolanaRpc(url);
}

export async function sendIxs(rpc, payer, ixs, label) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const signed = await signTransactionMessageWithSigners(message);
  const sig = getSignatureFromTransaction(signed);
  const wire = getBase64EncodedWireTransaction(signed);
  if (wire.length * 0.75 > 1232) throw new Error(`${label}: transaction is ${Math.round(wire.length * 0.75)} bytes, over the 1232-byte limit`);
  await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send();
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    if (value[0]?.confirmationStatus === 'confirmed' || value[0]?.confirmationStatus === 'finalized') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const tx = await rpc.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0, encoding: 'json' }).send();
  if (!tx) throw new Error(`${label}: transaction ${sig} not found after sending`);
  return { label, sig, err: tx.meta?.err ?? null, logs: tx.meta?.logMessages ?? [] };
}
