import React from "react";
import { Card } from "@/components/ui/card";
import { VoiceControls } from "./VoiceControls";

/** DFO fork: Voice settings tab. Same controls as the chat popover. */
export const VoiceTab: React.FC = () => (
  <Card className="p-6 space-y-3 max-w-md">
    <h3 className="text-heading-4">Voice</h3>
    <p className="text-caption text-muted-foreground">
      Controls for replies read aloud. These are the same controls as the gear next to Voice in the chat.
    </p>
    <VoiceControls />
  </Card>
);
