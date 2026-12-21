// Shape of the 429 page www.costco.com served on 2026-12-13, with its identifiers replaced.
export const KASADA_INTERSTITIAL = `<!DOCTYPE html><html><head></head><body><script>window.KPSDK={};KPSDK.now=typeof performance!=='undefined'&&performance.now?performance.now.bind(performance):Date.now.bind(Date);KPSDK.start=KPSDK.now();</script><script src="/0c7b1f2e-5a4d-4e8b-9c3a-1f2e3d4c5b6a/7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a/ips.js?KP_UIDz=0aBcDeF&amp;x-kpsdk-im=CDE-fgh"></script></body></html>`

// An ordinary page of the same site: it loads the Kasada SDK and configures it, but has no ips.js.
export const KASADA_PROTECTED_PAGE = `<!DOCTYPE html><html><head><title>Apple TV 4K | Store</title>
<script src="/0c7b1f2e-5a4d-4e8b-9c3a-1f2e3d4c5b6a/7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a/p.js"></script>
<script>async function protect() { var result = await window.KPSDK.configure([{ method: "POST", path: "/api/cart" }]) }</script>
</head><body><h1>Apple TV 4K</h1><p>${"Product details. ".repeat(200)}</p></body></html>`
