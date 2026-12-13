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
  return {
    label,
    sig,
    err: tx.meta?.err ?? null,
    logs: tx.meta?.logMessages ?? [],
    preTokenBalances: tx.meta?.preTokenBalances ?? [],
    postTokenBalances: tx.meta?.postTokenBalances ?? [],
  };
}

// Change in `owner`'s balance of `mint` across one sent transaction, in atomic units, read from
// the transaction's own pre/post token balances. A token account created in the transaction has
// no pre balance, which counts as zero.
export function tokenDelta(result, owner, mint) {
  const sum = (list) =>
    list.filter((b) => b.owner === owner && b.mint === mint).reduce((acc, b) => acc + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(result.postTokenBalances) - sum(result.preTokenBalances);
}

// web3.js v1 TransactionInstruction (as Raydium's SDK builds them) to a @solana/kit instruction.
export function fromWeb3Ix(ix) {
  return {
    programAddress: ix.programId.toBase58(),
    accounts: ix.keys.map((k) => ({ address: k.pubkey.toBase58(), role: (k.isSigner ? 2 : 0) | (k.isWritable ? 1 : 0) })),
    data: new Uint8Array(ix.data),
  };
}

// ComputeBudget SetComputeUnitLimit (instruction 2, u32 units). Large CLMM swaps cross many ticks
// and run out of the default 200k per instruction.
export function computeUnitLimitIx(units = 1_400_000) {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data };
}
