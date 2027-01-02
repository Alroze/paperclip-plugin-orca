// Styles shared by the settings page and the lanes page.
/** Shared styles for the plugin's pages. Host theme variables only, so light and dark both work. */
export const css = `
.orca{display:grid;gap:16px;font-size:13px;min-width:0;max-width:1180px;padding:2px;color:var(--foreground)}.orca *{box-sizing:border-box}
.orca h2{font-size:18px;margin:0}.orca .orca-tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid var(--border);margin:12px 0}.orca .orca-tab{background:none;border:0;border-bottom:2px solid transparent;padding:8px 12px;font:inherit;font-size:13px;color:var(--muted-foreground);cursor:pointer;margin-bottom:-1px}.orca .orca-tab:hover{color:var(--foreground)}.orca .orca-tab.on{color:var(--foreground);border-bottom-color:var(--primary);font-weight:600}.orca .orca-tab:focus-visible{outline:2px solid var(--ring);outline-offset:2px}.orca h3{font-size:14px;font-weight:600;margin:0}.orca p{margin:0}.orca .muted{color:var(--muted-foreground)}.orca .hint{color:var(--muted-foreground);font-size:12px}
.orca button,.orca select,.orca input{font:inherit}.orca :focus-visible{outline:2px solid var(--ring,#2563eb);outline-offset:2px}
.orca .card{border:1px solid var(--border);border-radius:10px;padding:14px 16px;display:grid;gap:10px;min-width:0}
.orca .row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}.orca .spread{justify-content:space-between}
.orca .btn{padding:5px 11px;min-height:30px;border:1px solid var(--border);border-radius:6px;background:transparent;color:var(--foreground);cursor:pointer}
.orca .btn:hover:not(:disabled){background:var(--accent)}.orca .btn.primary{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}
.orca .btn:disabled{opacity:.5;cursor:not-allowed}.orca .btn.small{padding:2px 8px;min-height:24px}
.orca input[type=text],.orca input[type=number],.orca select{padding:4px 7px;min-height:28px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:var(--foreground);max-width:100%;min-width:0}
.orca input[type=number]{width:70px}
.orca .scroll{overflow-x:auto;max-width:100%}.orca table{border-collapse:collapse;width:100%}
.orca th,.orca td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:middle}
.orca th{font-weight:600;color:var(--muted-foreground);white-space:nowrap}.orca td.c,.orca th.c{text-align:center}
.orca tr.prov td{background:var(--accent);font-weight:600}.orca tr.model td:first-child{padding-left:26px}
.orca .inh{opacity:.55}
.orca .banner{border:1px solid var(--border);border-left-width:4px;border-radius:6px;padding:10px 12px;display:grid;gap:4px}
.orca .banner.error{border-left-color:var(--destructive)}.orca .banner.ok{border-left-color:#16a34a}.orca .banner.info{border-left-color:#2563eb}
.orca .rule{border:1px solid var(--border);border-radius:8px;padding:10px 12px;display:grid;gap:8px}
.orca .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.orca .stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px;margin:0;padding:0;list-style:none}
.orca .stat{border:1px solid var(--border);border-radius:8px;padding:10px 12px;display:grid;gap:2px}
.orca .stat .n{font-size:22px;font-weight:600;line-height:1.1;font-variant-numeric:tabular-nums}.orca .stat .l{color:var(--muted-foreground);font-size:12px}
.orca td.num,.orca th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.orca .full{color:var(--destructive);font-weight:600}.orca code{font-size:12px}
.orca h4{font-size:13px;font-weight:600;margin:0}.orca .seg{display:inline-flex;border:1px solid var(--border);border-radius:6px;overflow:hidden}
.orca .seg button{border:0;border-radius:0;background:transparent;color:var(--foreground);padding:4px 10px;min-height:28px;cursor:pointer}.orca .seg button[aria-pressed=true]{background:var(--primary);color:var(--primary-foreground)}
.orca .legend{display:flex;flex-wrap:wrap;gap:6px 14px;margin:0;padding:0;list-style:none;font-size:12px}.orca .legend li{display:flex;align-items:center;gap:6px}
.orca .sw{width:10px;height:10px;border-radius:2px;display:inline-block;flex:none}
.orca .chart text{fill:var(--muted-foreground);font-size:11px}.orca .chart .grid{stroke:var(--border);stroke-width:1}.orca .chart .cap{stroke:var(--foreground);stroke-width:1;stroke-dasharray:4 3;opacity:.6}
.orca .chart .hit{fill:transparent}.orca .chart .hit:hover{fill:var(--accent);opacity:.35}
.orca .lanes{margin:0;padding:0;list-style:none;display:grid;gap:4px}.orca .lanes li{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;padding:4px 0;border-bottom:1px solid var(--border)}
.orca .lanes .no{font-variant-numeric:tabular-nums;color:var(--muted-foreground);min-width:52px}
.orca .subs{margin:0;padding:0 0 0 8px;list-style:none;display:grid;gap:4px;font-size:0.92em}.orca .subs li{overflow-wrap:anywhere}
.orca{--series-1:#257de0;--series-2:#f47230;--series-3:#00b894;--series-4:#f2a600;--series-5:#ee7fac;--series-6:#008a17;--series-7:#6a4ce2;--series-8:#ec4647}
.dark .orca,[data-theme=dark] .orca{--series-1:#338ced;--series-2:#e76624;--series-3:#00a888;--series-4:#d28e05;--series-5:#e24d8b;--series-6:#0aac23;--series-7:#9887ef;--series-8:#eb6263}
`;
