import React, { createContext, useState, useContext, useCallback, useEffect, useMemo, useRef } from 'react';
import { TabPersistenceService } from '@/services/tabPersistence';
import { SessionPersistenceService } from '@/services/sessionPersistence';
import { api } from '@/lib/api';
import { getDefaultProjectPath } from '@/lib/dfoHome';
import { buildProjectPathIndex, resolveRestoredProjectPath } from '@/lib/projectPaths';
import type { PromptModel } from '@/lib/dfoCodex';

export interface Tab {
  id: string;
  type: 'chat' | 'agent' | 'agents' | 'projects' | 'usage' | 'mcp' | 'settings' | 'claude-md' | 'claude-file' | 'agent-execution' | 'create-agent' | 'import-agent';
  title: string;
  sessionId?: string;  // for chat tabs
  sessionData?: any; // for chat tabs - stores full session object
  agentRunId?: string; // for agent tabs
  agentData?: any; // for agent-execution tabs
  claudeFileId?: string; // for claude-file tabs
  initialProjectPath?: string; // for chat tabs; for projects tabs, the project to show
  homeRequest?: number; // DFO fork: bumped to make a projects tab re-open initialProjectPath
  projectPath?: string; // for agent-execution tabs
  status: 'active' | 'idle' | 'running' | 'complete' | 'error';
  hasUnsavedChanges: boolean;
  order: number;
  pinned?: boolean; // DFO fork: pinned tabs sit at the left and can't be closed until unpinned
  engine?: 'claude' | 'codex' | 'quick' | `custom:${string}`; // DFO fork (12.30.26): chat engine, shown as a tab badge
  initialModel?: PromptModel; // DFO fork: picker start for a fresh chat
  icon?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One place the user has been: a chat (by session id, so it survives the tab
 * being closed or reused) or a view in a specific tab.
 */
export interface NavEntry {
  key: string;
  tabId: string;
  type: Tab['type'];
  title: string;
  sessionId?: string;
  sessionData?: any;
  initialProjectPath?: string;
}

interface TabContextType {
  tabs: Tab[];
  activeTabId: string | null;
  addTab: (tab: Omit<Tab, 'id' | 'order' | 'createdAt' | 'updatedAt'>) => string;
  removeTab: (id: string) => void;
  updateTab: (id: string, updates: Partial<Tab>) => void;
  setActiveTab: (id: string) => void;
  reorderTabs: (startIndex: number, endIndex: number) => void;
  getTabById: (id: string) => Tab | undefined;
  closeAllTabs: () => void;
  getTabsByType: (type: 'chat' | 'agent') => Tab[];
  /** True when goBack() has somewhere to go */
  canGoBack: boolean;
  /** Title of the place goBack() would return to */
  backTitle: string | null;
  /** Return to the previously active chat/tab/view (from a chat: the home page) */
  goBack: () => void;
  /** True when goForward() has somewhere to go */
  canGoForward: boolean;
  /** Title of the place goForward() would return to */
  forwardTitle: string | null;
  /** Undo the last goBack() */
  goForward: () => void;
  /** Drop a chat from the navigation history (e.g. after it was deleted) */
  forgetSessionInHistory: (sessionId: string) => void;
  /** Open the chat list (home page) for the current chat's project, else the last shown one, else ClaudeVault */
  goToChats: () => void;
}

const TabContext = createContext<TabContextType | undefined>(undefined);

// const STORAGE_KEY = 'opcode_tabs'; // No longer needed - persistence disabled
const MAX_TABS = 20;
const MAX_HISTORY = 50;

/** Chats are keyed by session so "back" still works after their tab changed. */
const getLocationKey = (tab: Tab): string =>
  tab.type === 'chat' && tab.sessionId ? `chat:${tab.sessionId}` : `tab:${tab.id}:${tab.type}`;

const toNavEntry = (tab: Tab): NavEntry => {
  const isChat = tab.type === 'chat';
  return {
    key: getLocationKey(tab),
    tabId: tab.id,
    type: tab.type,
    title: tab.title,
    sessionId: isChat ? tab.sessionId : undefined,
    sessionData: isChat ? tab.sessionData : undefined,
    initialProjectPath: isChat ? tab.initialProjectPath : undefined,
  };
};

/** Session object for a chat whose tab is gone, from the entry or localStorage. */
const resolveEntrySession = (entry: NavEntry): any | null => {
  if (entry.sessionData) return entry.sessionData;
  if (!entry.sessionId) return null;
  const stored = SessionPersistenceService.loadSession(entry.sessionId);
  return stored ? SessionPersistenceService.createSessionFromRestoreData(stored) : null;
};

/** Can this history entry be shown again with the current tabs? */
const isEntryRestorable = (entry: NavEntry, tabs: Tab[]): boolean => {
  const tab = tabs.find(t => t.id === entry.tabId);
  if (tab && getLocationKey(tab) === entry.key) return true;
  if (entry.type === 'chat' && entry.sessionId) {
    if (tabs.some(t => t.type === 'chat' && t.sessionId === entry.sessionId)) return true;
    return tabs.length < MAX_TABS && resolveEntrySession(entry) !== null;
  }
  return false;
};

/**
 * DFO fork: browser-style navigation. `entries` is the trail of places,
 * `index` the one being shown; entries after it are the "forward" places.
 */
interface NavState {
  entries: NavEntry[];
  index: number;
}

type NavTarget =
  | { kind: 'history'; index: number; entry: NavEntry; title: string }
  // Back from a chat goes to the home page: an open projects tab, or a new one
  | { kind: 'home'; homeTabId: string | null; projectPath?: string; title: string };

const EMPTY_NAV: NavState = { entries: [], index: -1 };

/** Nearest restorable entry from `start`, stepping by `step` (-1 back, +1 forward). */
const findRestorable = (nav: NavState, tabs: Tab[], start: number, step: -1 | 1): { index: number; entry: NavEntry } | null => {
  for (let i = start; i >= 0 && i < nav.entries.length; i += step) {
    if (isEntryRestorable(nav.entries[i], tabs)) {
      return { index: i, entry: nav.entries[i] };
    }
  }
  return null;
};

/** Folder name of a project path, for tooltips (either slash style). */
const folderName = (path?: string): string => {
  if (!path) return '';
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
};

/** Where Back goes. From a chat it is always the home page (projects/chats list). */
const findBackTarget = (nav: NavState, tabs: Tab[], activeTab: Tab | undefined): NavTarget | null => {
  const previous = findRestorable(nav, tabs, nav.index - 1, -1);
  if (activeTab?.type === 'chat') {
    if (previous && previous.entry.type === 'projects') {
      return { kind: 'history', ...previous, title: previous.entry.title };
    }
    // Prefer the projects tab visited most recently, else any projects tab
    let home: Tab | undefined;
    for (let i = nav.index - 1; i >= 0 && !home; i--) {
      const entry = nav.entries[i];
      if (entry.type !== 'projects') continue;
      home = tabs.find(t => t.id === entry.tabId && t.type === 'projects');
    }
    home = home || tabs.find(t => t.type === 'projects');
    if (!home && tabs.length >= MAX_TABS) {
      return previous ? { kind: 'history', ...previous, title: previous.entry.title } : null;
    }
    const projectPath = activeTab.initialProjectPath || activeTab.sessionData?.project_path;
    return {
      kind: 'home',
      homeTabId: home ? home.id : null,
      projectPath,
      title: folderName(projectPath) || (home ? home.title : 'Projects'),
    };
  }
  return previous ? { kind: 'history', ...previous, title: previous.entry.title } : null;
};

/** Where Forward goes: the next restorable place after the current one. */
const findForwardTarget = (nav: NavState, tabs: Tab[]): { index: number; entry: NavEntry } | null =>
  findRestorable(nav, tabs, nav.index + 1, 1);

/** Keeps the entries `keep` accepts; the index follows the current place. */
const filterNav = (prev: NavState, keep: (e: NavEntry) => boolean): NavState => {
  const entries: NavEntry[] = [];
  let index = -1;
  prev.entries.forEach((entry, i) => {
    if (!keep(entry)) return;
    entries.push(entry);
    if (i <= prev.index) index = entries.length - 1;
  });
  return { entries, index: entries.length > 0 ? Math.max(index, 0) : -1 };
};

/** Caps the trail at MAX_HISTORY, dropping the oldest places. */
const capNav = (nav: NavState): NavState => {
  const overflow = nav.entries.length - MAX_HISTORY;
  if (overflow <= 0) return nav;
  return { entries: nav.entries.slice(overflow), index: Math.max(nav.index - overflow, 0) };
};

export const TabProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  // Navigation trail (DFO fork): places in visit order plus the current index
  const [nav, setNav] = useState<NavState>(EMPTY_NAV);
  const isInitialized = useRef(false);
  const saveTimeoutRef = useRef<NodeJS.Timeout>();

  // Load tabs from storage on mount
  useEffect(() => {
    const loadTabs = async () => {
    if (isInitialized.current) return;
    isInitialized.current = true;

    // Migrate from old format if needed
    TabPersistenceService.migrateFromOldFormat();

    // Try to load saved tabs
    const { tabs: savedTabs, activeTabId: savedActiveTabId } = TabPersistenceService.loadTabs();
    
    if (savedTabs.length > 0) {
      // Persisted project paths may be stale (older builds could save a wrongly
      // reconstructed path). Re-resolve them from the backend, but only when
      // there is a chat tab to restore, and with a single listing call.
      let currentPaths: ReadonlyMap<string, string> = new Map();
      if (savedTabs.some((tab) => tab.type === 'chat' && tab.sessionId)) {
        try {
          currentPaths = buildProjectPathIndex(await api.listProjects());
        } catch (error) {
          console.warn('Could not refresh project paths, using saved ones:', error);
        }
      }

      // For chat tabs, restore session data
      const restoredTabs = await Promise.all(savedTabs.map(async (tab) => {
        if (tab.type === 'chat' && tab.sessionId) {
          // Check if session can be restored
          const storedData = SessionPersistenceService.loadSession(tab.sessionId);
          if (storedData) {
            const projectPath = resolveRestoredProjectPath(
              storedData.projectPath,
              storedData.projectId,
              currentPaths
            );
            const sessionData = { ...storedData, projectPath };
            if (projectPath !== storedData.projectPath) {
              // Repair the saved record so the stale path is not reused next time
              SessionPersistenceService.saveSession(
                storedData.sessionId,
                storedData.projectId,
                projectPath,
                storedData.lastMessageCount,
                storedData.scrollPosition
              );
            }
            // Create a Session object for the tab
            const session = SessionPersistenceService.createSessionFromRestoreData(sessionData);
            return {
              ...tab,
              sessionData: session,
              initialProjectPath: sessionData.projectPath
            };
          }
        }
        return tab;
      }));
      
      // DFO fork: smart launch. If a saved chat was the active tab at close,
      // reopen it (Back goes to the chat list). Otherwise open the chat list,
      // with the last chat one Forward click away.
      // DFO fork (12.14.26): no Projects tab at launch when any other tab is open.
      // DFO reaches the chat list from the sidebar; Back still works because it
      // turns the current tab into the chat list on its own. A pinned Projects tab stays.
      const keptTabs = restoredTabs
        .filter(tab => tab.type !== 'projects' || tab.pinned)
        .map((tab, index) => ({ ...tab, order: index }));
      if (keptTabs.some(tab => tab.type !== 'projects')) {
        setTabs(keptTabs);
        const startTab = keptTabs.find(tab => tab.id === savedActiveTabId) ?? keptTabs[0];
        setActiveTabId(startTab.id);
        setNav({ entries: [toNavEntry(startTab)], index: 0 });
        return;
      }

      let home = restoredTabs.find(tab => tab.type === 'projects');
      let startTabs = restoredTabs;
      if (home) {
        // Forget the project a previous Back showed: start on the default one
        const fresh: Tab = { ...home, initialProjectPath: undefined, homeRequest: undefined };
        startTabs = restoredTabs.map(tab => (tab.id === fresh.id ? fresh : tab));
        home = fresh;
      } else {
        home = createHomeTab(0);
        startTabs = [home, ...restoredTabs].map((tab, index) => ({ ...tab, order: index }));
      }
      const lastTab = startTabs.find(tab => tab.id === savedActiveTabId);
      setTabs(startTabs);
      const reopenChat = !!lastTab && lastTab.type === 'chat' && !!lastTab.sessionData;
      if (reopenChat && lastTab) {
        setActiveTabId(lastTab.id);
        setNav({ entries: [toNavEntry(home), toNavEntry(lastTab)], index: 1 });
      } else {
        setActiveTabId(home.id);
      }
      if (!reopenChat && lastTab && lastTab.id !== home.id) {
        setNav({ entries: [toNavEntry(home), toNavEntry(lastTab)], index: 0 });
      }
    } else {
      // Create default projects tab if no saved tabs
      const defaultTab = createHomeTab(0);
      setTabs([defaultTab]);
      setActiveTabId(defaultTab.id);
    }
    };
    
    loadTabs();
  }, []);

  // Save tabs to localStorage with debounce
  useEffect(() => {
    // Don't save if not initialized
    if (!isInitialized.current) return;
    
    // Clear existing timeout
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    // Debounce saving to avoid excessive writes
    saveTimeoutRef.current = setTimeout(() => {
      TabPersistenceService.saveTabs(tabs, activeTabId);
    }, 500); // Wait 500ms after last change before saving

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [tabs, activeTabId]);

  // Save tabs immediately when window is about to close
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (isInitialized.current && tabs.length > 0) {
        TabPersistenceService.saveTabs(tabs, activeTabId);
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      // Save one final time when component unmounts
      if (isInitialized.current && tabs.length > 0) {
        TabPersistenceService.saveTabs(tabs, activeTabId);
      }
    };
  }, [tabs, activeTabId]);

  const generateTabId = () => {
    return `tab-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  };

  /** A projects tab (the home page). */
  function createHomeTab(order: number, projectPath?: string): Tab {
    const now = new Date();
    return {
      id: generateTabId(),
      type: 'projects',
      title: 'Projects',
      initialProjectPath: projectPath,
      status: 'idle',
      hasUnsavedChanges: false,
      order,
      icon: 'folder',
      createdAt: now,
      updatedAt: now,
    };
  }

  // Record navigation (DFO fork): a new place drops the forward entries and
  // is added after the current one. Back/Forward move the index first, so when
  // they activate a tab it already matches the current entry.
  const activeTabForHistory = activeTabId ? tabs.find(tab => tab.id === activeTabId) : undefined;
  const activeLocationKey = activeTabForHistory ? getLocationKey(activeTabForHistory) : null;
  useEffect(() => {
    if (!activeTabForHistory) return;
    const entry = toNavEntry(activeTabForHistory);
    setNav(prev => {
      const current = prev.entries[prev.index];
      // Same place, or the same chat tab whose session id just arrived or
      // changed: refresh the snapshot instead of adding a phantom place
      const samePlace = current && (
        current.key === entry.key ||
        (current.tabId === entry.tabId && current.type === 'chat' && entry.type === 'chat')
      );
      if (current && samePlace) {
        if (
          current.key === entry.key &&
          current.tabId === entry.tabId &&
          current.title === entry.title &&
          current.sessionData === entry.sessionData &&
          current.initialProjectPath === entry.initialProjectPath
        ) {
          return prev;
        }
        const entries = [...prev.entries];
        entries[prev.index] = entry;
        return { entries, index: prev.index };
      }
      const entries = [...prev.entries.slice(0, prev.index + 1), entry];
      return capNav({ entries, index: entries.length - 1 });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeLocationKey,
    activeTabForHistory?.title,
    activeTabForHistory?.sessionData,
    activeTabForHistory?.initialProjectPath,
  ]);

  const backTarget = useMemo(
    () => findBackTarget(nav, tabs, activeTabForHistory),
    [nav, tabs, activeTabForHistory]
  );
  const forwardTarget = useMemo(() => findForwardTarget(nav, tabs), [nav, tabs]);

  /** Tab id that shows a history entry, reopening a closed chat if needed. */
  const resolveDestination = (entry: NavEntry): string | null => {
    const sameTab = tabs.find(t => t.id === entry.tabId);
    if (sameTab && getLocationKey(sameTab) === entry.key) return sameTab.id;
    if (entry.type !== 'chat' || !entry.sessionId) return null;
    const openTab = tabs.find(t => t.type === 'chat' && t.sessionId === entry.sessionId);
    if (openTab) return openTab.id;
    const sessionData = resolveEntrySession(entry);
    if (!sessionData) return null;
    // DFO fork: the chat's own tab became the chat list (sidebar Chats):
    // turn it back into the chat in place instead of opening another tab
    if (sameTab && sameTab.type === 'projects' && !sameTab.hasUnsavedChanges) {
      setTabs(prev => prev.map(t => (
        t.id === sameTab.id
          ? {
              ...t,
              type: 'chat',
              title: entry.title,
              icon: 'message-square',
              sessionId: entry.sessionId,
              sessionData,
              initialProjectPath: entry.initialProjectPath || sessionData.project_path,
              homeRequest: undefined,
              status: 'idle',
              updatedAt: new Date(),
            }
          : t
      )));
      return sameTab.id;
    }
    // The chat's tab was closed or reused: reopen it in a new tab
    if (tabs.length >= MAX_TABS) return null;
    const now = new Date();
    const reopened: Tab = {
      id: generateTabId(),
      type: 'chat',
      title: entry.title,
      sessionId: entry.sessionId,
      sessionData,
      initialProjectPath: entry.initialProjectPath || sessionData.project_path,
      status: 'idle',
      hasUnsavedChanges: false,
      order: tabs.length,
      icon: 'message-square',
      createdAt: now,
      updatedAt: now,
    };
    setTabs(prev => [...prev, reopened]);
    return reopened.id;
  };

  const goBack = useCallback(() => {
    const target = findBackTarget(nav, tabs, activeTabForHistory);
    if (!target) return;

    // Leaving a chat for the home page: show that chat's project (fresh list)
    const leavingChat = activeTabForHistory?.type === 'chat';
    const chatProjectPath = leavingChat
      ? activeTabForHistory?.initialProjectPath || activeTabForHistory?.sessionData?.project_path
      : undefined;

    if (target.kind === 'history') {
      const destinationId = resolveDestination(target.entry);
      if (!destinationId) return;
      if (chatProjectPath && target.entry.type === 'projects') {
        setTabs(prev => prev.map(t => (
          t.id === destinationId
            ? { ...t, initialProjectPath: chatProjectPath, homeRequest: Date.now(), updatedAt: new Date() }
            : t
        )));
      }
      setNav(prev => ({ ...prev, index: target.index }));
      setActiveTabId(destinationId);
      return;
    }

    // Home page: reuse a projects tab or open one next to the chat. The chat
    // stays open in its tab, so Forward returns to it as it was.
    let home = target.homeTabId ? tabs.find(t => t.id === target.homeTabId) : undefined;
    if (home) {
      if (target.projectPath) {
        const shown = { ...home, initialProjectPath: target.projectPath, homeRequest: Date.now(), updatedAt: new Date() };
        setTabs(prev => prev.map(t => (t.id === shown.id ? shown : t)));
        home = shown;
      }
    } else {
      const chatIndex = tabs.findIndex(t => t.id === activeTabId);
      const insertAt = chatIndex >= 0 ? chatIndex + 1 : tabs.length;
      home = createHomeTab(insertAt, target.projectPath);
      const created = home;
      setTabs(prev => {
        const next = [...prev];
        next.splice(Math.min(insertAt, next.length), 0, created);
        return next.map((t, index) => ({ ...t, order: index }));
      });
    }
    const homeEntry = toNavEntry(home);
    // Put home just before the chat: Back lands on it, Forward returns to the chat
    setNav(prev => {
      const index = Math.max(prev.index, 0);
      const entries = [...prev.entries.slice(0, index), homeEntry, ...prev.entries.slice(index)];
      return capNav({ entries, index });
    });
    setActiveTabId(home.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav, tabs, activeTabForHistory, activeTabId]);

  const goForward = useCallback(() => {
    const target = findForwardTarget(nav, tabs);
    if (!target) return;
    const destinationId = resolveDestination(target.entry);
    if (!destinationId) return;
    setNav(prev => ({ ...prev, index: target.index }));
    setActiveTabId(destinationId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav, tabs]);

  // DFO fork: sidebar "Chats" button. Shows the all-sessions list for the
  // project of the chat you're in (or the last list shown, or ClaudeVault).
  // Reuses an open projects tab; navigation history records it like any click.
  //
  // The list opens in the tab you're in (11.22.26 fix: it used to jump to the
  // first projects tab, so pressing Chats from a new tab changed some other
  // tab). Exceptions, where it opens in a new tab right next to this one
  // instead: a chat with a reply still running (switching the tab away would
  // cut off its live view) and a tab with unsaved changes.
  const goToChats = useCallback(() => {
    const active = activeTabId ? tabs.find(t => t.id === activeTabId) : undefined;
    const chatProjectPath =
      active?.type === 'chat'
        ? active.initialProjectPath || active.sessionData?.project_path
        : undefined;
    const lastListPath =
      (active?.type === 'projects' ? active.initialProjectPath : undefined) ||
      tabs.find(t => t.type === 'projects' && t.initialProjectPath)?.initialProjectPath;
    const keepActive =
      !active ||
      (active.type === 'chat' && active.status === 'running') ||
      active.hasUnsavedChanges;

    const show = (projectPath: string | undefined) => {
      if (active && !keepActive) {
        // Turn the current tab into the chat list. A saved chat stays in
        // history by session id, so Back still returns to it.
        setTabs(prev => prev.map(t => (
          t.id === active.id
            ? {
                ...t,
                type: 'projects',
                title: 'Projects',
                icon: 'folder',
                sessionId: undefined,
                sessionData: undefined,
                initialProjectPath: projectPath ?? t.initialProjectPath,
                homeRequest: Date.now(),
                status: 'idle',
                updatedAt: new Date(),
              }
            : t
        )));
        setActiveTabId(active.id);
        return;
      }
      if (tabs.length >= MAX_TABS) return;
      const activeIndex = active ? tabs.findIndex(t => t.id === active.id) : -1;
      const insertAt = activeIndex >= 0 ? activeIndex + 1 : tabs.length;
      const created = createHomeTab(insertAt, projectPath);
      setTabs(prev => {
        const next = [...prev];
        next.splice(Math.min(insertAt, next.length), 0, created);
        return next.map((t, index) => ({ ...t, order: index }));
      });
      setActiveTabId(created.id);
    };

    if (chatProjectPath || lastListPath) {
      show(chatProjectPath || lastListPath);
      return;
    }
    getDefaultProjectPath()
      .then(path => show(path ?? undefined))
      .catch(() => show(undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeTabId]);

  const forgetSessionInHistory = useCallback((sessionId: string) => {
    setNav(prev => filterNav(prev, e => e.sessionId !== sessionId));
  }, []);

  const addTab = useCallback((tabData: Omit<Tab, 'id' | 'order' | 'createdAt' | 'updatedAt'>): string => {
    if (tabs.length >= MAX_TABS) {
      throw new Error(`Maximum number of tabs (${MAX_TABS}) reached`);
    }

    const newTab: Tab = {
      ...tabData,
      id: generateTabId(),
      order: tabs.length,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    setTabs(prevTabs => [...prevTabs, newTab]);
    setActiveTabId(newTab.id);
    return newTab.id;
  }, [tabs.length]);

  const removeTab = useCallback((id: string) => {
    // Views in a closed tab are gone; chats stay so "back" can reopen them
    setNav(prev => filterNav(prev, e => e.tabId !== id || (e.type === 'chat' && !!e.sessionId)));
    setTabs(prevTabs => {
      const filteredTabs = prevTabs.filter(tab => tab.id !== id);
      
      // Reorder remaining tabs
      const reorderedTabs = filteredTabs.map((tab, index) => ({
        ...tab,
        order: index
      }));

      // Update active tab if necessary
      if (activeTabId === id && reorderedTabs.length > 0) {
        const removedTabIndex = prevTabs.findIndex(tab => tab.id === id);
        const newActiveIndex = Math.min(removedTabIndex, reorderedTabs.length - 1);
        setActiveTabId(reorderedTabs[newActiveIndex].id);
      } else if (reorderedTabs.length === 0) {
        setActiveTabId(null);
      }

      return reorderedTabs;
    });
  }, [activeTabId]);

  const updateTab = useCallback((id: string, updates: Partial<Tab>) => {
    setTabs(prevTabs => 
      prevTabs.map(tab => 
        tab.id === id 
          ? { ...tab, ...updates, updatedAt: new Date() }
          : tab
      )
    );
  }, []);

  const setActiveTab = useCallback((id: string) => {
    if (tabs.find(tab => tab.id === id)) {
      setActiveTabId(id);
    }
  }, [tabs]);

  const reorderTabs = useCallback((startIndex: number, endIndex: number) => {
    setTabs(prevTabs => {
      const newTabs = [...prevTabs];
      const [removed] = newTabs.splice(startIndex, 1);
      newTabs.splice(endIndex, 0, removed);
      
      // Update order property
      return newTabs.map((tab, index) => ({
        ...tab,
        order: index
      }));
    });
  }, []);

  const getTabById = useCallback((id: string): Tab | undefined => {
    return tabs.find(tab => tab.id === id);
  }, [tabs]);

  const closeAllTabs = useCallback(() => {
    setTabs([]);
    setActiveTabId(null);
    setNav(EMPTY_NAV);
    TabPersistenceService.clearTabs();
  }, []);

  const getTabsByType = useCallback((type: 'chat' | 'agent'): Tab[] => {
    return tabs.filter(tab => tab.type === type);
  }, [tabs]);

  const value: TabContextType = {
    tabs,
    activeTabId,
    addTab,
    removeTab,
    updateTab,
    setActiveTab,
    reorderTabs,
    getTabById,
    closeAllTabs,
    getTabsByType,
    canGoBack: backTarget !== null,
    backTitle: backTarget ? backTarget.title : null,
    goBack,
    canGoForward: forwardTarget !== null,
    forwardTitle: forwardTarget ? forwardTarget.entry.title : null,
    goForward,
    forgetSessionInHistory,
    goToChats
  };

  return (
    <TabContext.Provider value={value}>
      {children}
    </TabContext.Provider>
  );
};

export const useTabContext = () => {
  const context = useContext(TabContext);
  if (!context) {
    throw new Error('useTabContext must be used within a TabProvider');
  }
  return context;
};
