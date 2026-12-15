import React from 'react';
import { Bot, BarChart3, Settings, FileText, Network, Info, MessagesSquare } from 'lucide-react';
import { cn } from '@/lib/utils';

// DFO fork: left sidebar holding the actions that used to live in the title bar.

interface SidebarProps {
  /** Type of the active tab, used to highlight the matching item */
  activeTabType?: string;
  /** Open the all-sessions list (home page) */
  onChatsClick: () => void;
  onAgentsClick: () => void;
  onUsageClick: () => void;
  onSettingsClick: () => void;
  onClaudeClick: () => void;
  onMCPClick: () => void;
  onInfoClick: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTabType,
  onChatsClick,
  onAgentsClick,
  onUsageClick,
  onSettingsClick,
  onClaudeClick,
  onMCPClick,
  onInfoClick,
}) => {
  // DFO fork (12.14.26): Usage Dashboard and CLAUDE.md hidden. The dashboard's numbers
  // didn't match DFO's real usage (the status bar plan meters cover it); the CLAUDE.md
  // tab edits the global ~\.claude\CLAUDE.md, which loads in every session.
  // To bring one back, delete its `hidden: true`.
  const items: { label: string; icon: React.ElementType; onClick: () => void; tab?: string; hidden?: boolean }[] = ([
    { label: 'Chats', icon: MessagesSquare, onClick: onChatsClick, tab: 'projects' },
    { label: 'Agents', icon: Bot, onClick: onAgentsClick, tab: 'agents' },
    { label: 'Usage Dashboard', icon: BarChart3, onClick: onUsageClick, tab: 'usage', hidden: true },
    { label: 'Settings', icon: Settings, onClick: onSettingsClick, tab: 'settings' },
    { label: 'CLAUDE.md', icon: FileText, onClick: onClaudeClick, tab: 'claude-md', hidden: true },
    { label: 'MCP Servers', icon: Network, onClick: onMCPClick, tab: 'mcp' },
    { label: 'About', icon: Info, onClick: onInfoClick },
  ] as { label: string; icon: React.ElementType; onClick: () => void; tab?: string; hidden?: boolean }[]).filter(item => !item.hidden);

  return (
    <nav
      aria-label="Sidebar"
      data-hud="menu"
      className="w-[200px] flex-shrink-0 h-full bg-card border-r border-border flex flex-col gap-1 p-2 overflow-y-auto"
    >
      {items.map(({ label, icon: Icon, onClick, tab }) => {
        const active = !!tab && tab === activeTabType;
        return (
          <button
            key={label}
            type="button"
            onClick={onClick}
            aria-current={active ? 'page' : undefined}
            data-hud="menu-item"
            className={cn(
              'w-full flex items-center gap-3 px-3 py-2 rounded-md text-sm text-left transition-colors',
              active
                ? 'bg-accent text-accent-foreground font-medium'
                : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'
            )}
          >
            <Icon size={16} className="flex-shrink-0" />
            <span className="truncate">{label}</span>
          </button>
        );
      })}
    </nav>
  );
};
