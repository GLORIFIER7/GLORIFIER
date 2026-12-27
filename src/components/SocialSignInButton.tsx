import React from 'react';

export const SocialSignInButton: React.FC<{ label: string; busy: boolean; onClick: () => void }> = ({ label, busy, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={busy}
    className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700 bg-white px-4 py-3 text-sm font-semibold text-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
  >
    <span aria-hidden="true" className="font-bold">{label[0]}</span>
    {`Continue with ${label}`}
  </button>
);
