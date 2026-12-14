import React, { useCallback, useEffect, useRef, useState } from "react";
import type { VerdictCard as VerdictCardData } from "@sigi/shared-types";
import { SigiApiError, verify, type ClientErrorCode } from "../lib/api.js";
import { BYOK_STORAGE_KEY, PENDING_STORAGE_KEY } from "../lib/constants.js";
import { validateVerifyInput, MAX_TEXT_LENGTH } from "../lib/request.js";
import {
  answerPrivateModeQuery,
  createPrivateModeToggle,
  isPrivateModeQuery,
  resolvePanelTabId,
} from "../lib/privateMode.js";
import type { PendingVerification, VerifyInput } from "../lib/types.js";
import { formatRetryAfter, isStalePending } from "../lib/verdict.js";
import { VerdictCard } from "./VerdictCard.js";

type Phase = "idle" | "loading" | "error" | "done";
type FormMode = VerifyInput["type"];

const MODE_LABELS: Record<FormMode, string> = {
  text: "Text",
  url: "Link",
  image: "Image URL",
};

const ERROR_HINTS: Partial<Record<ClientErrorCode, string>> = {
  QUOTA_EXCEEDED: "Hourly or daily quota reached for this key/IP.",
  GLOBAL_DAILY_CAP_REACHED: "The shared daily subnet cap is exhausted.",
  SSRF_BLOCKED: "The URL resolves to a private, bogon, or metadata address.",
  PRIVATE_TEE_UNAVAILABLE:
    "No fallback to public subnets was made. Retry later, or turn Private Mode off yourself.",
  UNAUTHORIZED: "The API key was rejected. Check your BYOK key in settings.",
  INVALID_PAYLOAD: "The request was rejected by the Core API validator.",
};

function pendingToInput(pending: PendingVerification): VerifyInput | null {
  switch (pending.type) {
    case "text":
      return pending.text ? { type: "text", text: pending.text } : null;
    case "url":
      return pending.url ? { type: "url", url: pending.url } : null;
    case "image":
      return pending.media_url ? { type: "image", mediaUrl: pending.media_url } : null;
    default:
      return null;
  }
}

function errorMessage(error: SigiApiError): string {
  const hint = ERROR_HINTS[error.code];
  return hint ? `${error.message} ${hint}` : error.message;
}

export function App() {
  const [mode, setMode] = useState<FormMode>("text");
  // Mode Privat TEE is React-memory-only on purpose: it is never persisted to
  // chrome.storage.* so the toggle leaves no trace on disk after the panel closes.
  const [privateModeTee, setPrivateModeTee] = useState(false);
  const [privateModeNotice, setPrivateModeNotice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [caption, setCaption] = useState("");

  const [phase, setPhase] = useState<Phase>("idle");
  const [verdict, setVerdict] = useState<VerdictCardData | null>(null);
  const [error, setError] = useState<SigiApiError | null>(null);

  const [byokKey, setByokKey] = useState("");
  const [hasByok, setHasByok] = useState(false);
  const [keyStatus, setKeyStatus] = useState<string | null>(null);

  const requestSequence = useRef(0);
  const lastInput = useRef<VerifyInput | null>(null);
  const lastConsumedPending = useRef(0);
  // The toggle is written synchronously, so a right-click in the same tick as
  // enabling private mode is answered with the new state instead of the
  // previous one. It stays in memory only: nothing is persisted to storage.
  const privateModeToggle = useRef(createPrivateModeToggle()).current;

  // The service worker asks this panel whether Mode Privat TEE is on before it
  // stages a context-menu payload. The toggle lives in React state only, so the
  // panel answers from its own state and nothing is mirrored into storage.
  //
  // The query carries the tab the worker is asking about. Every open panel
  // listens, and the first response wins, so a panel that belongs to another
  // tab stays silent: it must not answer for a tab it does not own.
  useEffect(() => {
    const listener = (
      message: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: unknown) => void
    ): boolean => {
      if (!isPrivateModeQuery(message)) return false;

      void resolvePanelTabId().then((tabId) => {
        // Another tab's panel: stay silent so the worker cannot mistake this
        // answer for the one it asked for.
        const answer = answerPrivateModeQuery(
          message,
          tabId,
          privateModeToggle.read()
        );
        if (!answer) return;
        sendResponse(answer);
      });
      return true;
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [privateModeToggle]);

  const runVerification = useCallback(async (input: VerifyInput) => {
    const sequence = ++requestSequence.current;
    const privateModeTee = privateModeToggle.read();
    lastInput.current = input;
    setPhase("loading");
    setError(null);
    setVerdict(null);

    try {
      const card = await verify(input, { privateModeTee });
      if (sequence !== requestSequence.current) return;
      setVerdict(card);
      setPhase("done");
    } catch (caught) {
      if (sequence !== requestSequence.current) return;
      setError(
        caught instanceof SigiApiError
          ? caught
          : new SigiApiError("NETWORK_ERROR", "Unexpected error while verifying.")
      );
      setPhase("error");
    }
  }, []);

  const applyPending = useCallback(
    (pending: PendingVerification) => {
      if (pending.ts === lastConsumedPending.current) return;
      if (typeof pending.ts !== "number" || isStalePending(pending.ts)) return;
      lastConsumedPending.current = pending.ts;

      const input = pendingToInput(pending);
      if (!input) return;

      // Fail closed: a context-menu payload has already been written to
      // chrome.storage.session by the service worker, so it can never be part
      // of a Private Mode TEE request (which must leave zero storage trace).
      // The panel discards it and asks the user to paste the text instead.
      if (privateModeToggle.read()) {
        setPrivateModeNotice(
          "Private Mode ignores context-menu payloads because they are staged in browser storage. Paste the text to verify it privately."
        );
        return;
      }

      setMode(input.type);
      if (input.type === "text") setText(input.text ?? "");
      if (input.type === "url") setUrl(input.url ?? "");
      if (input.type === "image") setImageUrl(input.mediaUrl ?? "");
      void runVerification(input);
    },
    [runVerification]
  );

  useEffect(() => {
    let active = true;

    void (async () => {
      try {
        const stored = await chrome.storage.session.get(PENDING_STORAGE_KEY);
        const pending = stored[PENDING_STORAGE_KEY] as PendingVerification | undefined;
        if (!active || !pending) return;
        await chrome.storage.session.remove(PENDING_STORAGE_KEY);
        if (active) applyPending(pending);
      } catch (caught) {
        console.error("[sigi] failed to read pending verification", caught);
      }
    })();

    // `chrome.storage.session.onChanged` only reports session-area changes,
    // so there is no area-name argument to filter on.
    const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>) => {
      const pending = changes[PENDING_STORAGE_KEY]?.newValue as
        | PendingVerification
        | undefined;
      if (!pending) return;
      void chrome.storage.session.remove(PENDING_STORAGE_KEY);
      applyPending(pending);
    };

    chrome.storage.session.onChanged.addListener(onStorageChanged);

    void (async () => {
      try {
        const stored = await chrome.storage.local.get(BYOK_STORAGE_KEY);
        const value = stored[BYOK_STORAGE_KEY];
        if (active && typeof value === "string" && value.trim().length > 0) {
          setHasByok(true);
        }
      } catch (caught) {
        console.error("[sigi] failed to read BYOK key", caught);
      }
    })();

    return () => {
      active = false;
      chrome.storage.session.onChanged.removeListener(onStorageChanged);
    };
  }, [applyPending]);

  const inputFromForm = (): VerifyInput => {
    if (mode === "text") return { type: "text", text };
    if (mode === "url") return { type: "url", url };
    return { type: "image", mediaUrl: imageUrl, caption };
  };

  const validationMessage = validateVerifyInput(inputFromForm(), {
    privateModeTee,
  });
  const touched =
    mode === "text"
      ? text.trim().length > 0
      : mode === "url"
        ? url.trim().length > 0
        : imageUrl.trim().length > 0;

  const submitForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (validationMessage) return;
    void runVerification(inputFromForm());
  };

  const saveByokKey = async () => {
    const trimmed = byokKey.trim();
    if (!trimmed) {
      setKeyStatus("Enter a key before saving.");
      return;
    }
    await chrome.storage.local.set({ [BYOK_STORAGE_KEY]: trimmed });
    setHasByok(true);
    setByokKey("");
    setKeyStatus("BYOK key saved locally in chrome.storage.local.");
  };

  const clearByokKey = async () => {
    await chrome.storage.local.remove(BYOK_STORAGE_KEY);
    setHasByok(false);
    setByokKey("");
    setKeyStatus("BYOK key removed. Using the shared public_demo key.");
  };

  const isLoading = phase === "loading";

  return (
    <main className="app">
      <header className="app__header">
        <div>
          <h1 className="app__title">Sigi</h1>
          <p className="app__subtitle">Multi-surface truth &amp; verification</p>
        </div>
        <span className="app__surface">Chrome Extension</span>
      </header>

      <form className="form" onSubmit={submitForm} aria-busy={isLoading}>
        <label className={`tee ${privateModeTee ? "tee--on" : ""}`}>
          <input
            type="checkbox"
            checked={privateModeTee}
            onChange={(event) => {
              const next = event.target.checked;
              // Write the memory-only toggle synchronously: a right-click in the
              // same tick as enabling private mode must be answered with the new
              // state, not the one from the previous render.
              privateModeToggle.write(next);
              setPrivateModeTee(next);
              setPrivateModeNotice(null);
              if (next) {
                setMode("text");
                // Drop any payload staged before private mode was enabled so no
                // content from that selection lingers in browser storage.
                void chrome.storage.session
                  .remove(PENDING_STORAGE_KEY)
                  .catch((error: unknown) =>
                    console.error("[sigi] failed to clear staged payload", error)
                  );
              }
            }}
          />
          <span className="tee__label">Mode Privat TEE</span>
          <span className="tee__hint">
            Text only. Runs inside the TEE subnet. Nothing is cached or logged, and
            nothing is written to this device&apos;s storage.
          </span>
          {privateModeTee && (
            <span className="tee__badges">
              <span className="tag">zero-cache</span>
              <span className="tag">zero-log</span>
              <span className="tag">memory-only</span>
            </span>
          )}
        </label>

        <div className="tabs" role="group" aria-label="Content type">
          {(Object.keys(MODE_LABELS) as FormMode[]).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              disabled={privateModeTee && value !== "text"}
              title={
                privateModeTee && value !== "text"
                  ? "Mode Privat TEE accepts text only"
                  : undefined
              }
              className={`tab ${mode === value ? "tab--active" : ""}`}
              onClick={() => setMode(value)}
            >
              {MODE_LABELS[value]}
            </button>
          ))}
        </div>

        {mode === "text" && (
          <label className="field">
            <span className="field__label">Claim or transcript</span>
            <textarea
              rows={5}
              maxLength={MAX_TEXT_LENGTH}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="Paste the text you want to fact-check…"
            />
            <span className="field__counter">
              {text.length}/{MAX_TEXT_LENGTH}
            </span>
          </label>
        )}

        {mode === "url" && (
          <label className="field">
            <span className="field__label">URL</span>
            <input
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://x.com/… or https://news.site/…"
              spellCheck={false}
            />
          </label>
        )}

        {mode === "image" && (
          <>
            <label className="field">
              <span className="field__label">Image URL</span>
              <input
                type="url"
                value={imageUrl}
                onChange={(event) => setImageUrl(event.target.value)}
                placeholder="https://cdn.site/image.jpg"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span className="field__label">Caption (optional)</span>
              <textarea
                rows={2}
                maxLength={MAX_TEXT_LENGTH}
                value={caption}
                onChange={(event) => setCaption(event.target.value)}
                placeholder="Context shown with the image…"
              />
            </label>
          </>
        )}

        <button className="primary" type="submit" disabled={isLoading || Boolean(validationMessage)}>
          {isLoading ? "Verifying across 5 subnets…" : "Verify with Sigi"}
        </button>

        {validationMessage && touched && !isLoading && (
          <p className="hint" role="note">
            {validationMessage}
          </p>
        )}
      </form>

      {privateModeNotice && (
        <p className="hint" role="status">
          {privateModeNotice}
        </p>
      )}

      {isLoading && (
        <div className="status" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>
            {privateModeTee
              ? "Running inside the Private Mode TEE. Nothing is cached or logged."
              : "Contacting the Core API. Typical verdict: 6–16s."}
          </span>
        </div>
      )}

      {phase === "error" && error && (
        <div className="error" role="alert">
          <div className="error__header">
            <span className="error__code mono">{error.code}</span>
            {error.retryAfterSeconds !== undefined && (
              <span className="muted">
                retry in {formatRetryAfter(error.retryAfterSeconds)}
              </span>
            )}
          </div>
          <p className="error__message">{errorMessage(error)}</p>
          {error.code === "PRIVATE_TEE_UNAVAILABLE" && (
            <p className="error__notice" role="note">
              Fail-closed: the request was not sent to any public subnet. Nothing
              was cached or logged. Disabling Private Mode is an explicit choice
              below — the extension never switches you over automatically.
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                if (lastInput.current) void runVerification(lastInput.current);
              }}
              disabled={!lastInput.current}
            >
              Retry
            </button>
            {error.code === "PRIVATE_TEE_UNAVAILABLE" && lastInput.current && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setPrivateModeTee(false);
                  privateModeToggle.write(false);
                  void runVerification(lastInput.current as VerifyInput);
                }}
              >
                Verify without Private Mode
              </button>
            )}
          </div>
        </div>
      )}

      {phase === "done" && verdict && <VerdictCard card={verdict} />}

      <details className="settings">
        <summary>API key (BYOK)</summary>
        <p className="settings__status">
          {hasByok
            ? "Using your saved BYOK key from chrome.storage.local."
            : "Using the shared public_demo key, rate-limited per IP."}
        </p>
        <label className="field">
          <span className="field__label">BYOK API key</span>
          <input
            type="password"
            value={byokKey}
            onChange={(event) => setByokKey(event.target.value)}
            placeholder={hasByok ? "Saved key — enter a new one to replace" : "Optional"}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="actions">
          <button type="button" className="secondary" onClick={() => void saveByokKey()}>
            Save key
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => void clearByokKey()}
            disabled={!hasByok}
          >
            Clear key
          </button>
        </div>
        {keyStatus && (
          <p className="hint" role="status">
            {keyStatus}
          </p>
        )}
        <p className="settings__hint">
          Keys are stored only in chrome.storage.local on this device and sent as X-API-Key.
        </p>
      </details>
    </main>
  );
}
