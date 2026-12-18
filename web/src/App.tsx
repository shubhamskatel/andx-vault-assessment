// One screen: connect, show chain/account/balances, deposit, review -> sign -> submit a withdrawal,
// then wait for the indexer before showing the new projected balance. See flow.ts for the
// invalidation rule and confirmation policy. All values are rendered as React text (no
// dangerouslySetInnerHTML anywhere), so user input and API strings cannot inject markup.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Address, Hex } from 'viem';
import { CHAIN_ID, DEADLINE_SECONDS, DEMO_ACCOUNTS, WITHDRAW_GAS_UPPER_BOUND } from './config';
import { ctxKeyOf, deadlineFrom, describeError, flowReducer, initialFlow, isReconciled, type Review } from './flow';
import { defaultServices, type ApiAccount, type ApiHealth, type Services, type WalletAdapter, type WalletState } from './services';
import { formatWei, parseAmount, parseRecipient } from './validate';

const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h);
const eth = (wei: bigint | string) => `${formatWei(typeof wei === 'string' ? BigInt(wei) : wei)} ETH`;

export function App({ services: injectedServices }: { services?: Services }) {
  const services = useMemo(() => injectedServices ?? defaultServices(), [injectedServices]);
  const { api, chain } = services;

  const [vault, setVault] = useState<Address | null>(null);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [health, setHealth] = useState<ApiHealth | null>(null);
  const [wallet, setWallet] = useState<WalletAdapter | null>(null);
  const [ws, setWs] = useState<WalletState>({ account: null, chainId: null });
  const [account, setAccount] = useState<ApiAccount | null>(null);
  const [ethBal, setEthBal] = useState<bigint | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [flow, dispatch] = useReducer(flowReducer, initialFlow);
  const [depositAmt, setDepositAmt] = useState('');
  const [recipient, setRecipient] = useState('');
  const [withdrawAmt, setWithdrawAmt] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const key = ctxKeyOf(ws.account, ws.chainId);
  const keyRef = useRef(key);
  keyRef.current = key;
  const wrongChain = ws.account !== null && ws.chainId !== CHAIN_ID;
  const ready = ws.account !== null && !wrongChain && vault !== null && key !== null;
  const busy = ['signing', 'sending', 'pending', 'included'].includes(flow.step.kind);

  // Wallet account/chain changes reset the flow (and drop late async results: see flow.ts).
  useEffect(() => dispatch({ type: 'context', key }), [key]);

  useEffect(() => {
    api.deployment()
      .then((d) => {
        if (!d) setDeployError('No vault deployment found. Run `make seed`.');
        else if (d.chainId !== CHAIN_ID) setDeployError(`Deployment is for chain ${d.chainId}, expected ${CHAIN_ID}.`);
        else setVault(d.address);
      })
      .catch((e: unknown) => setDeployError(describeError(e)));
  }, [api]);

  // One polling loop per (account, vault); the cleanup guarantees loops never multiply.
  const refresh = useCallback(async () => {
    const h = await api.health().catch(() => null);
    setHealth(h);
    if (!ws.account) return;
    const [a, b] = await Promise.all([api.account(ws.account).catch(() => null), chain.ethBalance(ws.account).catch(() => null)]);
    if (keyRef.current !== key) return; // account changed while fetching
    setAccount(a);
    setEthBal(b);
  }, [api, chain, ws.account, key]);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 2000);
    return () => clearInterval(t);
  }, [refresh]);

  // Reconciliation: an included tx becomes "indexed" only once the API projection has caught up.
  useEffect(() => {
    const st = flow.step;
    if (st.kind === 'included' && account && key && isReconciled(account, st)) dispatch({ type: 'indexed', key, hash: st.hash });
  }, [flow.step, account, key]);

  useEffect(() => {
    if (!wallet) return;
    return wallet.subscribe(setWs);
  }, [wallet]);

  const connect = async (w: WalletAdapter) => {
    setConnectError(null);
    try {
      setWallet(w);
      setAccount(null);
      setEthBal(null);
      setWs(await w.connect());
    } catch (e) {
      setConnectError(describeError(e));
    }
  };

  const track = async (k: string, hash: Hex, replay?: { auth: Review['auth']; sig: Hex }) => {
    const r = await chain.waitForReceipt(hash);
    let reason: string | null = null;
    if (r.status === 'reverted' && replay && vault && ws.account) {
      reason = await chain.revertReason(vault, replay.auth, replay.sig, ws.account, r.blockNumber);
    }
    dispatch({ type: 'receipt', key: k, hash, status: r.status, blockNumber: r.blockNumber, reason });
    void refresh();
  };

  const deposit = async () => {
    setFormError(null);
    if (!ready || !wallet || !vault || !key) return;
    const amt = parseAmount(depositAmt);
    if (!amt.ok) return setFormError(amt.error);
    if (ethBal !== null && amt.value > ethBal) return setFormError(`Insufficient wallet balance: you have ${eth(ethBal)}`);
    dispatch({ type: 'send-start', key, op: 'deposit' });
    try {
      const hash = await wallet.sendDeposit(vault, amt.value);
      dispatch({ type: 'sent', key, op: 'deposit', hash });
      await track(key, hash);
    } catch (e) {
      dispatch({ type: 'failed', key, op: 'deposit', message: describeError(e) });
    }
  };

  const review = async () => {
    setFormError(null);
    if (!ready || !vault || !ws.account || !key) return;
    const to = parseRecipient(recipient);
    if (!to.ok) return setFormError(to.error);
    const amt = parseAmount(withdrawAmt);
    if (!amt.ok) return setFormError(amt.error);
    if (!account) return setFormError('Vault balance not loaded yet');
    if (account.stale) return setFormError(`Indexed data is stale (${account.staleReason ?? 'unknown'}); withdrawals are paused until the indexer recovers.`);
    if (amt.value > BigInt(account.balanceWei)) return setFormError(`Insufficient vault balance: ${eth(account.balanceWei)} available`);
    try {
      const [nonce, now, maxFeePerGas] = await Promise.all([chain.nonce(vault, ws.account), chain.latestTimestamp(), chain.maxFeePerGas()]);
      const r: Review = {
        auth: { owner: ws.account, recipient: to.value, amount: amt.value, nonce, deadline: deadlineFrom(now, Date.now(), DEADLINE_SECONDS) },
        vault, chainId: CHAIN_ID, maxFeePerGas, gasUpperBound: WITHDRAW_GAS_UPPER_BOUND,
      };
      dispatch({ type: 'review', key, review: r });
    } catch (e) {
      setFormError(describeError(e));
    }
  };

  const sign = async (r: Review) => {
    if (!wallet || !key || !ws.account) return;
    dispatch({ type: 'sign-start', key });
    try {
      const signature = await wallet.signWithdraw(r.vault, r.auth);
      let gasEstimate: bigint | null = null;
      let preflightError: string | null = null;
      try {
        gasEstimate = await chain.estimateWithdraw(r.vault, r.auth, signature, ws.account);
      } catch (e) {
        preflightError = describeError(e);
      }
      dispatch({ type: 'signed', key, signature, gasEstimate, preflightError });
    } catch (e) {
      dispatch({ type: 'failed', key, op: 'withdraw', message: describeError(e) });
    }
  };

  const submit = async (r: Review, signature: Hex, gas?: bigint) => {
    if (!wallet || !key) return;
    dispatch({ type: 'send-start', key, op: 'withdraw' });
    try {
      const hash = await wallet.sendWithdraw(r.vault, r.auth, signature, gas);
      dispatch({ type: 'sent', key, op: 'withdraw', hash, signedNonce: r.auth.nonce, submitted: { auth: r.auth, signature, vault: r.vault } });
      await track(key, hash, { auth: r.auth, sig: signature });
    } catch (e) {
      dispatch({ type: 'failed', key, op: 'withdraw', message: describeError(e) });
    }
  };

  // Demo only: resend the last signed withdrawal with a fixed gas limit (skipping the estimate that
  // would refuse it), to show on screen that the vault rejects a replay and the UI reports the revert.
  const replay = async () => {
    const last = flow.lastSubmitted;
    if (!last || !wallet || !key) return;
    const r: Review = { auth: last.auth, vault: last.vault, chainId: CHAIN_ID, maxFeePerGas: 0n, gasUpperBound: WITHDRAW_GAS_UPPER_BOUND };
    await submit(r, last.signature, 200_000n);
  };

  const st = flow.step;
  const idx = health?.indexer;

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 760, margin: '1.5rem auto', padding: '0 1rem', lineHeight: 1.45 }}>
      <h1 style={{ marginBottom: 0 }}>AndX Vault</h1>
      <p style={{ marginTop: 4, color: '#555' }}>Local test chain only (chainId {CHAIN_ID}). No real funds.</p>

      <section aria-label="status" style={box}>
        <strong>Indexer: </strong>
        {health === null ? 'API unreachable' : health.dataHealthy
          ? <span>healthy, indexed block {idx?.indexedBlock} / head {idx?.chainHead}</span>
          : <span role="alert" style={{ color: '#a40' }}>not healthy ({idx?.reason ?? idx?.status ?? 'unknown'}). Balances may be out of date.</span>}
        <div><strong>Vault: </strong>{vault ?? <span role="alert">{deployError ?? 'loading…'}</span>}</div>
      </section>

      <section aria-label="wallet" style={box}>
        {!ws.account ? (
          <div>
            <button disabled={!services.injected} onClick={() => services.injected && void connect(services.injected)}>
              Connect browser wallet{services.injected ? '' : ' (none detected)'}
            </button>{' '}
            <span>or demo wallet (TEST-ONLY anvil keys):</span>{' '}
            {DEMO_ACCOUNTS.map((d) => (
              <button key={d.address} onClick={() => void connect(services.demo(d.privateKey, d.label))}>{d.label}</button>
            ))}
            {connectError && <p role="alert" style={err}>{connectError}</p>}
          </div>
        ) : (
          <div>
            <div><strong>{wallet?.label}</strong>{' '}<button onClick={() => { setWallet(null); setWs({ account: null, chainId: null }); }}>Disconnect</button></div>
            <div><strong>Account: </strong><code>{ws.account}</code></div>
            <div><strong>Chain: </strong>{ws.chainId}{wrongChain && (
              <span role="alert" style={err}> Wrong network: switch to {CHAIN_ID}.{' '}
                <button onClick={() => void wallet?.switchChain().catch((e: unknown) => setConnectError(describeError(e)))}>Switch network</button>
              </span>
            )}</div>
            <div><strong>Wallet balance: </strong>{ethBal === null ? '…' : eth(ethBal)}</div>
            <div><strong>Vault credit (indexed): </strong>{account ? <>
              {eth(account.balanceWei)} · nonce {account.nonce} · as of block {account.indexedBlock}
              {account.stale && <span role="alert" style={err}> STALE ({account.staleReason})</span>}
            </> : '…'}</div>
            {connectError && <p role="alert" style={err}>{connectError}</p>}
          </div>
        )}
      </section>

      {flow.notice && <p role="alert" style={{ ...box, background: '#fff4e0' }}>{flow.notice}</p>}

      <section aria-label="deposit" style={box}>
        <h2 style={h2}>Deposit</h2>
        <label>Amount (ETH) <input aria-label="deposit amount" value={depositAmt} onChange={(e) => setDepositAmt(e.target.value)} disabled={!ready || busy} /></label>{' '}
        <button onClick={() => void deposit()} disabled={!ready || busy}>Deposit</button>
      </section>

      <section aria-label="withdraw" style={box}>
        <h2 style={h2}>Withdraw (signed authorisation)</h2>
        <div><label>Recipient <input aria-label="recipient" size={44} value={recipient} onChange={(e) => setRecipient(e.target.value)} disabled={!ready || busy} /></label></div>
        <div><label>Amount (ETH) <input aria-label="withdraw amount" value={withdrawAmt} onChange={(e) => setWithdrawAmt(e.target.value)} disabled={!ready || busy} /></label>{' '}
          <button onClick={() => void review()} disabled={!ready || busy}>Review</button></div>
        {formError && <p role="alert" style={err}>{formError}</p>}

        {(st.kind === 'review' || st.kind === 'signing' || st.kind === 'signed') && (
          <div aria-label="review" style={{ ...box, background: '#f6f8ff' }}>
            <h3 style={{ margin: 0 }}>Review before signing</h3>
            <table><tbody>
              <tr><td>Owner</td><td><code>{st.review.auth.owner}</code></td></tr>
              <tr><td>Recipient</td><td><code>{st.review.auth.recipient}</code></td></tr>
              <tr><td>Amount</td><td>{eth(st.review.auth.amount)} ({st.review.auth.amount.toString()} wei)</td></tr>
              <tr><td>Chain</td><td>{st.review.chainId}</td></tr>
              <tr><td>Vault</td><td><code>{st.review.vault}</code></td></tr>
              <tr><td>Nonce</td><td>{st.review.auth.nonce.toString()}</td></tr>
              <tr><td>Expires</td><td>{new Date(Number(st.review.auth.deadline) * 1000).toLocaleTimeString()} ({DEADLINE_SECONDS / 60} min)</td></tr>
              <tr><td>Estimated fee</td><td>
                {st.kind === 'signed' && st.gasEstimate !== null
                  ? <>{eth(st.gasEstimate * st.review.maxFeePerGas)} (gas {st.gasEstimate.toString()}, estimated with your signature)</>
                  : <>at most {eth(st.review.gasUpperBound * st.review.maxFeePerGas)} (≤ {st.review.gasUpperBound.toString()} gas)</>}
              </td></tr>
            </tbody></table>
            {st.kind === 'review' && <><button onClick={() => void sign(st.review)}>Sign withdrawal</button>{' '}<button onClick={() => dispatch({ type: 'reset' })}>Cancel</button></>}
            {st.kind === 'signing' && <p>Waiting for your signature in the wallet…</p>}
            {st.kind === 'signed' && <>
              <p>Signed: <code>{short(st.signature)}</code></p>
              {st.preflightError && <p role="alert" style={err}>Preflight failed, not submitting: {st.preflightError}</p>}
              <button onClick={() => void submit(st.review, st.signature)} disabled={st.preflightError !== null}>Submit through wallet</button>{' '}
              <button onClick={() => dispatch({ type: 'reset' })}>Discard signature</button>
            </>}
          </div>
        )}
      </section>

      <section aria-label="progress" aria-live="polite" style={box}>
        <h2 style={h2}>Transaction</h2>
        {st.kind === 'idle' && <p>No transaction in progress.</p>}
        {st.kind === 'sending' && <p>Confirm the {st.op} in your wallet…</p>}
        {st.kind === 'pending' && <p>Pending: <code>{short(st.hash)}</code>. A transaction hash is not success; waiting for the receipt…</p>}
        {st.kind === 'included' && <p>Included in block {st.blockNumber.toString()} (1 local confirmation). Waiting for the indexer before updating balances…</p>}
        {st.kind === 'indexed' && <p style={{ color: '#060' }}>
          {st.op === 'deposit' ? 'Deposit' : 'Withdrawal'} indexed at block {st.blockNumber.toString()}: balances above reflect it.
          Local chain: shallow reorgs are repaired by the indexer; this is not irreversible finality.</p>}
        {st.kind === 'reverted' && <p role="alert" style={err}>Reverted in block {st.blockNumber.toString()} (<code>{short(st.hash)}</code>): {st.reason ?? 'no reason available'}. No funds moved.</p>}
        {st.kind === 'error' && <p role="alert" style={err}>{st.op === 'deposit' ? 'Deposit' : 'Withdrawal'} failed: {st.message}</p>}
        {['indexed', 'reverted', 'error'].includes(st.kind) && <button onClick={() => dispatch({ type: 'reset' })}>Done</button>}
        {wallet?.kind === 'demo' && flow.lastSubmitted && ['indexed', 'reverted'].includes(st.kind) && (
          <> <button onClick={() => void replay()}>Demo: replay the same signature (should revert)</button></>
        )}
      </section>
    </main>
  );
}

const box = { border: '1px solid #ddd', borderRadius: 6, padding: '0.75rem 1rem', margin: '0.75rem 0' } as const;
const err = { color: '#b00020' } as const;
const h2 = { fontSize: '1.1rem', margin: '0 0 0.5rem' } as const;
