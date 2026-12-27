import React, { useRef, useState, Suspense } from 'react';
import { GLORIFIER_OFFICIAL_BRAND_ASSET } from '../lib/brand-assets';
import {
  ShieldCheck, Zap, Database, Scale, Layers,
  ShieldAlert, Coins, Lock,
  Globe2, Cpu, Bot, Network, FileText, BrainCircuit, Atom, Smartphone, Code2, Menu, X
} from 'lucide-react';
type HeaderIdentity = { uid: string; email: string | null; displayName: string | null };
const AuthPanel = React.lazy(() => import('./AuthPanel').then((module) => ({ default: module.AuthPanel })));

interface HeaderProps {
  activeTab: string;
  setActiveTab: (tab: string) => void;
  pendingOffersCount: number;
  currentUser: HeaderIdentity | null;
  onSignedOut: () => void;
}

const OFFICIAL_GLORIFIER_LOGO = `${import.meta.env.BASE_URL}${GLORIFIER_OFFICIAL_BRAND_ASSET.appAssetPath}`;

const TABS = [
  { id: 'overview', label: 'Overview', icon: Layers },
  { id: 'workspace', label: 'Workspace', icon: Code2 },
  { id: 'business_intelligence', label: 'Business Intelligence', icon: Database },
  { id: 'geas_architecture', label: 'Architecture', icon: BrainCircuit },
  { id: 'autonomous_core', label: 'Autonomous Core (Design)', icon: ShieldCheck },
  { id: 'ai_ceo', label: 'AI CEO', icon: BrainCircuit },
  { id: 'integrations', label: 'Intelligence', icon: Globe2 },
  { id: 'agent_network', label: 'Agent Network', icon: Network },
  { id: 'token_branding', label: 'Token Branding Bridge', icon: Coins },
  { id: 'discovery', label: 'Opportunity Discovery', icon: Zap },
  { id: 'sentinel', label: 'Code Sentinel Module', icon: Bot },
  { id: 'connections', label: 'Connections', icon: Lock },
  { id: 'mobile', label: 'Android Integration', icon: Smartphone },
  { id: 'scientists', label: 'Scientists', icon: Atom },
  { id: 'agent_miner', label: 'Agent Miner', icon: Cpu },
  { id: 'compliance', label: 'Compliance', icon: ShieldAlert },
  { id: 'control', label: 'Data Control', icon: ShieldCheck },
  { id: 'footprints', label: 'Data Footprints', icon: Database },
  { id: 'broker', label: 'AI Broker Module', icon: Scale },
];
const PRIMARY_IDS = new Set(['overview', 'workspace']);
const WORKSPACE_IDS = new Set(['integrations', 'sentinel', 'connections', 'compliance', 'control', 'footprints']);
const PRIMARY_TABS = TABS.filter(tab => PRIMARY_IDS.has(tab.id));
const MODULE_GROUPS = [
  { label: 'Workspace tools', tabs: TABS.filter(tab => WORKSPACE_IDS.has(tab.id)) },
  { label: 'Labs and designs', tabs: TABS.filter(tab => !PRIMARY_IDS.has(tab.id) && !WORKSPACE_IDS.has(tab.id)) },
];

interface TabButtonProps {
  tab: typeof TABS[number];
  active: boolean;
  onSelect: (id: string) => void;
  compact?: boolean;
  mobile?: boolean;
}

const TabButton = ({ tab, active, onSelect, compact = false, mobile = false }: TabButtonProps) => {
  const Icon = tab.icon;
  return (
    <button
      type="button"
      id={`${mobile ? 'mobile-tab-btn' : 'tab-btn'}-${tab.id}`}
      aria-current={active ? 'page' : undefined}
      onClick={() => onSelect(tab.id)}
      className={`flex min-h-11 items-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors ${
        compact ? 'w-full min-w-0 text-left leading-snug' : ''
      } ${
        active
          ? 'border-slate-700 bg-slate-900 text-white'
          : 'border-transparent text-slate-300 hover:bg-slate-900 hover:text-white'
      }`}
    >
      <Icon aria-hidden="true" className={`h-4 w-4 shrink-0 ${active ? 'text-emerald-400' : 'text-slate-400'}`} />
      <span>{tab.label}</span>
    </button>
  );
};

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  setActiveTab,
  pendingOffersCount,
  currentUser,
  onSignedOut,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);

  const mobileTrigger = useRef<HTMLButtonElement>(null);
  const modulesTrigger = useRef<HTMLButtonElement>(null);

  const handleTab = (tab: string) => {
    setActiveTab(tab);
    setMobileNavOpen(false);
    setMoreOpen(false);
  };

  const moduleGroups = (mobile: boolean) => MODULE_GROUPS.map(group => (
    <div key={group.label} role="group" aria-label={group.label}>
      <p aria-hidden="true" className="mb-1 px-3 pt-1 text-xs font-semibold uppercase tracking-wide text-slate-400">{group.label}</p>
      <div className="grid grid-cols-1 gap-1 min-[370px]:grid-cols-2">
        {group.tabs.map(tab => <TabButton key={tab.id} tab={tab} active={activeTab === tab.id} onSelect={handleTab} compact mobile={mobile} />)}
      </div>
    </div>
  ));

  return (
    <header className="sticky top-0 z-40 bg-[#080808]/95 backdrop-blur-sm border-b border-slate-800">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between gap-2 min-h-16 py-2">
          <button
            type="button"
            onClick={() => handleTab('overview')}
            className="flex min-w-0 items-center gap-2 text-left sm:gap-3"
            aria-label="GLORIFIER overview"
          >
            <div className="w-10 h-10 sm:w-12 sm:h-12 shrink-0 flex items-center justify-center overflow-hidden" aria-label="Official circular GLORIFIER SERVICES logo">
              {logoFailed ? (
                <span aria-label="GLORIFIER logo unavailable" className="text-slate-200 font-bold text-xl leading-none">G</span>
              ) : (
                <img
                  src={OFFICIAL_GLORIFIER_LOGO}
                  alt="GLORIFIER SERVICES official circular logo, EST 2022"
                  width={512}
                  height={512}
                  decoding="async"
                  loading="eager"
                  onError={() => setLogoFailed(true)}
                  className="block h-full w-full object-contain"
                />
              )}
            </div>
            <div>
              <p className="text-[15px] font-semibold tracking-[-0.03em] text-white flex flex-wrap items-center gap-x-1.5 gap-y-1">
                GLORIFIER
                <span className="hidden min-[420px]:inline text-[11px] px-1.5 py-0.5 rounded-sm text-emerald-300 border border-slate-700 font-mono">
                  AUTONOMOUS AI ENTERPRISE
                </span>
              </p>
              <p className="text-xs text-slate-400 hidden sm:block mt-0.5">
                AI-first operating model · verified status shown per module
              </p>
            </div>
          </button>

          <Suspense fallback={<div role="status" className="text-xs text-slate-400">Loading account status…</div>}>
            <AuthPanel currentUser={currentUser} onSignedOut={onSignedOut} />
          </Suspense>
        </div>

        <nav
          aria-label="Mobile navigation"
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMobileNavOpen(false);
          }}
          className="border-t border-slate-900 py-2 md:hidden"
          onKeyDown={event => {
            if (event.key !== 'Escape' || !mobileNavOpen) return;
            event.preventDefault();
            setMobileNavOpen(false);
            mobileTrigger.current?.focus();
          }}
        >
          <div className="flex justify-end">
            <button
              ref={mobileTrigger}
              type="button"
              aria-expanded={mobileNavOpen}
              aria-controls="mobile-navigation"
              onClick={() => setMobileNavOpen(open => !open)}
              className="flex min-h-11 items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm font-semibold text-slate-200"
            >
              {mobileNavOpen ? <X aria-hidden="true" className="h-4 w-4" /> : <Menu aria-hidden="true" className="h-4 w-4" />}
              {mobileNavOpen ? 'Close' : 'Menu'}
            </button>
          </div>
          <div id="mobile-navigation" hidden={!mobileNavOpen} className="mt-2 max-h-[55dvh] overflow-y-auto pb-2">
            <div className="space-y-2">
              <div role="group" aria-label="Start here" className="grid grid-cols-2 gap-1">
                {PRIMARY_TABS.map(tab => <TabButton key={tab.id} tab={tab} active={activeTab === tab.id} onSelect={handleTab} compact mobile />)}
              </div>
              {moduleGroups(true)}
            </div>
          </div>
        </nav>

        <nav
          aria-label="Primary navigation"
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMoreOpen(false);
          }}
          className="hidden items-center gap-2 border-t border-slate-900 py-2 md:flex"
          onKeyDown={event => {
            if (event.key !== 'Escape' || !moreOpen) return;
            event.preventDefault();
            setMoreOpen(false);
            modulesTrigger.current?.focus();
          }}
        >
          {PRIMARY_TABS.map(tab => <TabButton key={tab.id} tab={tab} active={activeTab === tab.id} onSelect={handleTab} />)}
          <div className="relative">
            <button
              ref={modulesTrigger}
              id="nav-more"
              type="button"
              aria-expanded={moreOpen}
              aria-controls="desktop-more-navigation"
              onClick={() => setMoreOpen(open => !open)}
              className="flex min-h-11 items-center gap-2 rounded-md border border-slate-700 px-3 py-2 text-sm font-medium text-slate-300 hover:bg-slate-900 hover:text-white"
            >
              {moreOpen ? <X aria-hidden="true" className="h-4 w-4" /> : <Menu aria-hidden="true" className="h-4 w-4" />}
              Modules
            </button>
            <div id="desktop-more-navigation" hidden={!moreOpen} className="absolute left-0 top-full mt-1 w-96 max-w-[calc(100vw-2rem)] max-h-[70dvh] overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2 shadow-2xl">
              <div className="space-y-2">{moduleGroups(false)}</div>
            </div>
          </div>
        </nav>
      </div>
    </header>
  );
};
