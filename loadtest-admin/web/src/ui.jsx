import React from 'react';
import { LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid, ResponsiveContainer } from 'recharts';

export const fmtMs = (v) => (v == null ? '-' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);
export const fmtT = (t) => new Date(t).toLocaleTimeString();
export const pctOrDash = (v) => (v == null ? '-' : `${v}%`);

/** Stored status UNVERIFIED is shown to people as NOT VERIFIED. */
export const statusText = (s) => (s === 'UNVERIFIED' ? 'NOT VERIFIED' : s);
export function Tile({ label, value, tone, hint }) { return <div className={`metric ${tone || ''}`} title={hint}><span>{label}</span><strong>{value}</strong></div>; }

export function Chart({ title, data, lines, note, unit }) {
  return (
    <div className="card chart"><h3>{title}</h3>
      {data.length < 2 ? <p className="muted">{note || 'Waiting for live data...'}</p> : (
        <ResponsiveContainer width="100%" height={200}>
          <LineChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={0.3} />
            <XAxis dataKey="time" fontSize={11} /><YAxis fontSize={11} allowDecimals={false} unit={unit} /><Tooltip /><Legend />
            {lines.map((l) => <Line key={l.key} type="monotone" dataKey={l.key} name={l.name} stroke={l.color} dot={false} connectNulls isAnimationActive={false} />)}
          </LineChart>
        </ResponsiveContainer>)}
    </div>
  );
}

export function Badge({ kind, children }) { return <span className={`badge ${kind}`}>{children}</span>; }
