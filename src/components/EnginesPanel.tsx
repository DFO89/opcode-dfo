import React, { useEffect, useState } from "react";
import { CheckCircle2, Loader2, Pencil, Plus, Trash2, XCircle } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { getErrorMessage } from "@/lib/apiAdapter";
import {
  BUILTIN_ENGINES,
  engineInfo,
  loadEngineSettings,
  removeEngine,
  saveEngine,
  setVaultPaths,
  testEngine,
  type CustomEngine,
  type EngineSettings,
  type EngineTestResult,
} from "@/lib/dfoEngines";
import { resetDefaultProjectPath } from "@/lib/dfoHome";

/**
 * DFO fork (12.31.26): Settings > Engines. The vault paths, the built-in
 * engines (Claude, Codex, Quick chat) and custom ones: OpenAI-compatible chat
 * servers (no file access) and ACP agents (work on files, every write goes
 * through Opcode's Bastion check).
 */

// Proposed starting points for the address box
const OPENAI_PRESETS: Array<{ name: string; url: string }> = [
  { name: "Qwen 4 (llama-server)", url: "http://127.0.0.1:8181/v1" },
  { name: "Ollama", url: "http://localhost:11434/v1" },
  { name: "LM Studio", url: "http://localhost:1234/v1" },
];

type Draft = {
  id?: string;
  kind: "openai" | "acp";
  name: string;
  base_url: string;
  command: string;
  default_model: string;
  /** "" = leave the saved key alone (for an edit) */
  apiKey: string;
  clearKey: boolean;
  hasKey: boolean;
};

const emptyDraft = (kind: "openai" | "acp"): Draft => ({
  kind,
  name: "",
  base_url: "",
  command: "",
  default_model: "",
  apiKey: "",
  clearKey: false,
  hasKey: false,
});

const TestLine: React.FC<{ result?: EngineTestResult | "running" }> = ({ result }) => {
  if (!result) return null;
  if (result === "running")
    return (
      <p className="text-xs text-muted-foreground flex items-center gap-1">
        <Loader2 className="h-3 w-3 animate-spin" /> Testing...
      </p>
    );
  return (
    <p className={cn("text-xs flex items-start gap-1", result.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive")}>
      {result.ok ? <CheckCircle2 className="h-3 w-3 mt-0.5 shrink-0" /> : <XCircle className="h-3 w-3 mt-0.5 shrink-0" />}
      <span className="break-all">
        {result.message}
        {result.models && result.models.length > 0 && (
          <span className="text-muted-foreground"> {result.models.slice(0, 8).join(", ")}{result.models.length > 8 ? ", ..." : ""}</span>
        )}
      </span>
    </p>
  );
};

export const EnginesPanel: React.FC = () => {
  const [settings, setSettings] = useState<EngineSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [vault, setVault] = useState("");
  const [notes, setNotes] = useState("");
  const [vaultMsg, setVaultMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [tests, setTests] = useState<Record<string, EngineTestResult | "running">>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const reload = async () => {
    try {
      const s = await loadEngineSettings();
      setSettings(s);
      setVault(s.vault_path);
      setNotes(s.notes_vault_path);
      setLoadError(null);
    } catch (err) {
      setLoadError(getErrorMessage(err));
    }
  };

  useEffect(() => {
    reload();
  }, []);

  const runTest = async (id: string) => {
    setTests((t) => ({ ...t, [id]: "running" }));
    try {
      const r = await testEngine(id);
      setTests((t) => ({ ...t, [id]: r }));
    } catch (err) {
      setTests((t) => ({ ...t, [id]: { ok: false, message: getErrorMessage(err) } }));
    }
  };

  const saveVaults = async () => {
    try {
      await setVaultPaths(vault, notes);
      resetDefaultProjectPath();
      setVaultMsg({ ok: true, text: "Saved. New chats start in the work vault." });
      reload();
    } catch (err) {
      setVaultMsg({ ok: false, text: getErrorMessage(err) });
    }
  };

  const edit = (e: CustomEngine) => {
    setDraftError(null);
    setDraft({
      id: e.id,
      kind: e.kind,
      name: e.name,
      base_url: e.base_url,
      command: e.command,
      default_model: e.default_model,
      apiKey: "",
      clearKey: false,
      hasKey: e.has_api_key,
    });
  };

  const saveDraft = async () => {
    if (!draft) return;
    try {
      const key = draft.clearKey ? "" : draft.apiKey.trim() ? draft.apiKey.trim() : null;
      const saved = await saveEngine(
        {
          id: draft.id,
          kind: draft.kind,
          name: draft.name,
          base_url: draft.base_url,
          command: draft.command,
          default_model: draft.default_model,
        },
        draft.kind === "openai" ? key : null
      );
      setDraft(null);
      setDraftError(null);
      await reload();
      runTest(saved.id);
    } catch (err) {
      setDraftError(getErrorMessage(err));
    }
  };

  const doRemove = async (id: string) => {
    try {
      await removeEngine(id);
      setConfirmRemove(null);
      reload();
    } catch (err) {
      setLoadError(getErrorMessage(err));
    }
  };

  return (
    <div className="space-y-6">
      {/* Vaults */}
      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-heading-4">Vaults</h3>
          <p className="text-caption text-muted-foreground mt-1">
            The work vault is where new chats start, and where notes-vault backups go. The notes vault is read-only
            content: every engine that writes through Opcode is refused there, except the functionality files you
            ask for. Leave a box empty for the default in your home folder.
          </p>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-1">
            <Label className="text-xs">Work vault</Label>
            <Input
              value={vault}
              onChange={(e) => setVault(e.target.value)}
              placeholder={settings?.effective_vault_path ?? "C:\\Users\\you\\ClaudeVault"}
              className="font-mono text-xs"
            />
            {settings?.effective_vault_path && (
              <p className="text-xs text-muted-foreground break-all">In use: {settings.effective_vault_path}</p>
            )}
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Notes vault (read-only)</Label>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={settings?.effective_notes_vault_path ?? "C:\\Users\\you\\Bastion_R_Local"}
              className="font-mono text-xs"
            />
            {settings?.effective_notes_vault_path && (
              <p className="text-xs text-muted-foreground break-all">In use: {settings.effective_notes_vault_path}</p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <Button size="sm" variant="outline" onClick={saveVaults}>
            Save vaults
          </Button>
          {vaultMsg && (
            <span className={cn("text-xs", vaultMsg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive")}>
              {vaultMsg.text}
            </span>
          )}
        </div>
      </Card>

      {/* Built-in */}
      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-heading-4">Built-in engines</h3>
          <p className="text-caption text-muted-foreground mt-1">
            Wired into Opcode, with extras a plug can't carry: plan meters, the chat list, names. Pick one in the
            prompt box's model picker. A chat stays on the engine it started with.
          </p>
        </div>
        <div className="space-y-2">
          {BUILTIN_ENGINES.map((id) => {
            const info = engineInfo(id);
            return (
              <div key={id} className="flex items-start gap-3">
                <span className={cn("mt-1 rounded px-1.5 py-0.5 text-caption font-medium shrink-0", info.cardClass)}>
                  {info.cardLabel}
                </span>
                <div className="flex-1 min-w-0 space-y-1">
                  <p className="text-sm">{info.title}</p>
                  <TestLine result={tests[id]} />
                </div>
                <Button size="sm" variant="ghost" onClick={() => runTest(id)}>
                  Test
                </Button>
              </div>
            );
          })}
        </div>
      </Card>

      {/* Custom */}
      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-heading-4">Your engines</h3>
          <p className="text-caption text-muted-foreground mt-1">
            <b>Chat model</b> (OpenAI-compatible): a local or online model server. It can only talk, with no file or
            shell access. <b>Agent</b> (ACP): a tool that works on files, started by a command. Its file writes go
            through Opcode's check first. An agent with its own built-in file tools can skip that check, so the
            Windows locks on the notes vault stay on.
          </p>
        </div>
        {loadError && <p className="text-xs text-destructive">{loadError}</p>}

        <div className="space-y-3">
          {settings && settings.engines.length === 0 && !draft && (
            <p className="text-sm text-muted-foreground">None yet.</p>
          )}
          {settings?.engines.map((e) => {
            const info = engineInfo(`custom:${e.id}`);
            return (
              <div key={e.id} className="flex items-start gap-3">
                <span className={cn("mt-1 rounded px-1.5 py-0.5 text-caption font-medium shrink-0", info.cardClass)}>
                  {e.kind === "acp" ? "Agent" : "Chat"}
                </span>
                <div className="flex-1 min-w-0 space-y-1">
                  <p className="text-sm font-medium">{e.name}</p>
                  <p className="text-xs text-muted-foreground font-mono break-all">
                    {e.kind === "acp" ? e.command : e.base_url}
                    {e.kind === "openai" && e.has_api_key ? "  (key saved)" : ""}
                  </p>
                  <TestLine result={tests[e.id]} />
                  {confirmRemove === e.id && (
                    <div className="flex items-center gap-2 text-xs">
                      <span>Remove {e.name}? Its chats stay saved but can't be continued.</span>
                      <Button size="sm" variant="destructive" className="h-7" onClick={() => doRemove(e.id)}>
                        Remove
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7" onClick={() => setConfirmRemove(null)}>
                        Cancel
                      </Button>
                    </div>
                  )}
                </div>
                <Button size="sm" variant="ghost" onClick={() => runTest(e.id)}>
                  Test
                </Button>
                <Button size="sm" variant="ghost" className="h-9 w-9 p-0" aria-label={`Edit ${e.name}`} onClick={() => edit(e)}>
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-9 w-9 p-0"
                  aria-label={`Remove ${e.name}`}
                  onClick={() => setConfirmRemove(e.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            );
          })}
        </div>

        {draft ? (
          <div className="rounded-md border border-border p-4 space-y-3">
            <div className="flex gap-2">
              {(["openai", "acp"] as const).map((k) => (
                <Button
                  key={k}
                  size="sm"
                  variant={draft.kind === k ? "default" : "outline"}
                  disabled={!!draft.id && draft.kind !== k}
                  onClick={() => setDraft({ ...draft, kind: k })}
                >
                  {k === "openai" ? "Chat model (OpenAI-compatible)" : "Agent (ACP)"}
                </Button>
              ))}
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Name</Label>
              <Input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder={draft.kind === "acp" ? "Gemini" : "Qwen 4"}
              />
            </div>
            {draft.kind === "openai" ? (
              <>
                <div className="space-y-1">
                  <Label className="text-xs">Server address (ends in /v1)</Label>
                  <Input
                    value={draft.base_url}
                    onChange={(e) => setDraft({ ...draft, base_url: e.target.value })}
                    placeholder="http://127.0.0.1:8181/v1"
                    className="font-mono text-xs"
                  />
                  <div className="flex flex-wrap gap-1 pt-1">
                    {OPENAI_PRESETS.map((p) => (
                      <Button
                        key={p.url}
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-xs"
                        onClick={() => setDraft({ ...draft, base_url: p.url, name: draft.name || p.name })}
                      >
                        {p.name}
                      </Button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">API key (optional, local servers need none)</Label>
                  <Input
                    type="password"
                    value={draft.apiKey}
                    onChange={(e) => setDraft({ ...draft, apiKey: e.target.value, clearKey: false })}
                    placeholder={draft.hasKey && !draft.clearKey ? "Saved. Type to replace" : ""}
                    autoComplete="off"
                  />
                  {draft.hasKey && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={draft.clearKey}
                        onChange={(e) => setDraft({ ...draft, clearKey: e.target.checked, apiKey: "" })}
                      />
                      Remove the saved key
                    </label>
                  )}
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Model to use if the server lists none (optional)</Label>
                  <Input
                    value={draft.default_model}
                    onChange={(e) => setDraft({ ...draft, default_model: e.target.value })}
                    className="font-mono text-xs"
                  />
                </div>
              </>
            ) : (
              <div className="space-y-1">
                <Label className="text-xs">Launch command (no shell: no pipes or redirects)</Label>
                <Input
                  value={draft.command}
                  onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                  placeholder="gemini --acp"
                  className="font-mono text-xs"
                />
              </div>
            )}
            {draftError && <p className="text-xs text-destructive">{draftError}</p>}
            <div className="flex gap-2">
              <Button size="sm" onClick={saveDraft}>
                Save and test
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="gap-2"
            onClick={() => {
              setDraftError(null);
              setDraft(emptyDraft("openai"));
            }}
          >
            <Plus className="h-4 w-4" />
            Add engine
          </Button>
        )}
      </Card>
    </div>
  );
};

export default EnginesPanel;
