import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiCall } from "@/lib/apiAdapter";

/**
 * DFO fork (12.31.26): Settings > Always allowed. Lists every "Always" choice
 * Codex keeps (its rules file), in plain words, with a Remove button. The
 * backend reads and edits the file; the window only names which rule.
 */
type AllowedRule = {
  rule: string[];
  command: string;
  label: string;
  added: string | null;
};

const sameRule = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export const AlwaysAllowedPanel: React.FC = () => {
  const [rules, setRules] = useState<AllowedRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string[] | null>(null);
  const [removing, setRemoving] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRules(await apiCall<AllowedRule[]>("always_allowed_list"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRules([]);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const remove = async (rule: string[]) => {
    setRemoving(true);
    setError(null);
    try {
      await apiCall("always_allowed_remove", { rule });
      setConfirming(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-heading-4">Things Codex can do without asking</h3>
            <p className="text-caption text-muted-foreground mt-1">
              Each time you click Always on a Codex card, it shows up here. Remove one and Codex asks again.
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={load} className="gap-1 shrink-0" title="Reload the list">
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>

        {rules === null ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing yet. When you click Always on a Codex card, it shows up here.
          </p>
        ) : (
          <div className="divide-y rounded-md border">
            {rules.map((r, i) => {
              const isConfirming = confirming !== null && sameRule(confirming, r.rule);
              return (
                <div key={i} className="flex items-start gap-3 p-3">
                  <div className="flex-1 min-w-0 space-y-0.5">
                    <div className="text-sm font-medium">{r.label}</div>
                    <div className="text-xs text-muted-foreground">
                      {r.added ? `Added ${r.added}` : "Added before Opcode tracked this"}
                    </div>
                    <code className="block text-xs font-mono text-muted-foreground/80 break-all">{r.command}</code>
                  </div>
                  {isConfirming ? (
                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                      <span className="text-xs">Codex will ask again next time. Remove?</span>
                      <div className="flex gap-1.5">
                        <Button size="sm" variant="destructive" disabled={removing} onClick={() => remove(r.rule)}>
                          {removing ? "Removing..." : "Remove"}
                        </Button>
                        <Button size="sm" variant="outline" disabled={removing} onClick={() => setConfirming(null)}>
                          Keep
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1 shrink-0"
                      onClick={() => setConfirming(r.rule)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Remove
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {error && <p className="text-xs text-destructive">{error}</p>}

        <p className="text-xs text-muted-foreground">Changes apply to new Codex chats.</p>
      </Card>
    </div>
  );
};
