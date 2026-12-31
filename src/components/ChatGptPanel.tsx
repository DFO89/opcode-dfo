import React, { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import {
  isChatGptUrl,
  readChatGptProjects,
  storeChatGptProjects,
  type ChatGptProject,
} from "@/lib/dfoChatGpt";

/**
 * DFO fork (12.30.26): the ChatGPT Projects the "Send to ChatGPT" button
 * offers. Each is a name plus the Project's URL from the browser's address bar.
 * Changes save as you type.
 */
export const ChatGptPanel: React.FC = () => {
  const [projects, setProjects] = useState<ChatGptProject[]>(readChatGptProjects);

  const update = (next: ChatGptProject[]) => {
    setProjects(next);
    storeChatGptProjects(next);
  };
  const change = (i: number, field: keyof ChatGptProject, value: string) =>
    update(projects.map((p, j) => (j === i ? { ...p, [field]: value } : p)));

  return (
    <div className="space-y-6">
      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-heading-4">Send to ChatGPT</h3>
          <p className="text-caption text-muted-foreground mt-1">
            The button next to the paperclip opens ChatGPT in your browser with the highlighted chat text (or the
            prompt box) filled in. You read it and send it there; Opcode never sends or reads ChatGPT. "New chat" is
            always in the menu. Add your ChatGPT Projects here so the Project's instructions apply: open the Project in
            the browser and copy its address.
          </p>
        </div>

        <div className="space-y-3">
          {projects.length === 0 && (
            <p className="text-sm text-muted-foreground">No Projects yet. The menu shows only "New chat".</p>
          )}
          {projects.map((p, i) => {
            const badUrl = p.url.trim() !== "" && !isChatGptUrl(p.url);
            return (
              <div key={i} className="flex items-start gap-2">
                <div className="w-48 shrink-0 space-y-1">
                  <Label className="text-xs">Name</Label>
                  <Input value={p.name} onChange={(e) => change(i, "name", e.target.value)} placeholder="Brainstorm" />
                </div>
                <div className="flex-1 space-y-1">
                  <Label className="text-xs">Project URL</Label>
                  <Input
                    value={p.url}
                    onChange={(e) => change(i, "url", e.target.value)}
                    placeholder="https://chatgpt.com/g/g-p-.../project"
                    className={cn("font-mono text-xs", badUrl && "border-destructive")}
                  />
                  {badUrl && <p className="text-xs text-destructive">Must be a https://chatgpt.com address</p>}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-5 h-9 w-9 p-0"
                  aria-label={`Remove ${p.name || "Project"}`}
                  onClick={() => update(projects.filter((_, j) => j !== i))}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            );
          })}
        </div>

        <Button variant="outline" size="sm" className="gap-2" onClick={() => update([...projects, { name: "", url: "" }])}>
          <Plus className="h-4 w-4" />
          Add Project
        </Button>
      </Card>
    </div>
  );
};

export default ChatGptPanel;
