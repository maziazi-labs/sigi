import React, { useState } from "react";

export function App() {
  const [privateModeTee, setPrivateModeTee] = useState(false);
  const [text, setText] = useState("");

  return (
    <main style={{ fontFamily: "Inter, system-ui, sans-serif", padding: 16 }}>
      <h1 style={{ fontSize: 18, margin: "0 0 8px" }}>Sigi Verification</h1>
      <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        <input
          type="checkbox"
          checked={privateModeTee}
          onChange={(e) => setPrivateModeTee(e.target.checked)}
        />
        <span>Mode Privat TEE (Targon SN4 — text only, memory-only)</span>
      </label>
      <textarea
        rows={5}
        style={{ width: "100%", padding: 8, boxSizing: "border-box" }}
        placeholder="Paste text claim or transcript..."
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </main>
  );
}
