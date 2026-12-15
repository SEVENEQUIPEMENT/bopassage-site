import { loadState, saveState, sync, resolveIds, recentPosts, publishLaunch, tiersFor, PLATFORMS, LAUNCH_TEXTS, gget, gpost, gdelete, runScheduled } from "./_lib.mjs";
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const pub = (st) => ({
  tiers: { Instagram: tiersFor("Instagram", st.config), Facebook: tiersFor("Facebook", st.config) }, platforms: PLATFORMS, counts: st.counts, lastError: st.lastError,
  log: st.log.slice(-200),
  scheduled: (st.scheduled || []).map(j => ({ id: j.id, at: j.at, label: j.label, fb: j.fb, ig: j.ig, done: !!j.done, error: j.error || null, video: !!j.video, fbId: j.fbId || null, igId: j.igId || null })),
  draws: Object.fromEntries(Object.entries(st.draws).map(([k, d]) => [k, d.pending ? { pending: true, reason: d.reason } : { ...d, participants: d.participants, winner: { name: d.winner.name, permalink: d.winner.permalink || "" } }])),
  config: { autoPost: st.config.autoPost, requireTag: st.config.requireTag, enabled: st.config.enabled, igMediaId: st.config.igMediaId || "", fbPostId: st.config.fbPostId || "", igMediaIds: st.config.igMediaIds || [], fbPostIds: st.config.fbPostIds || [], manual: st.config.manual || { Instagram: [], Facebook: [] }, igUsername: st.config.igUsername, fbPageName: st.config.fbPageName, tiers: st.config.tiers },
});
export default async (req) => {
  try { return await handle(req); } catch (e) { return J({ error: e.message }, 500); }
};
async function handle(req) {
  if (req.method === "GET") return J(pub(await loadState()));
  if (req.method !== "POST") return J({ error: "méthode" }, 405);
  const body = await req.json().catch(() => ({}));
  if (!process.env.ADMIN_SECRET || body.secret !== process.env.ADMIN_SECRET) return J({ error: "non autorisé" }, 401);
  let st = await loadState();
  if (body.action === "config") { st.config = { ...st.config, ...body.config }; await saveState(st); }
  if (body.action === "reset-draw" && body.key) { delete st.draws[body.key]; await saveState(st); }
  if (body.action === "sync") { st = (await sync({ force: true })).state; }
  if (body.action === "posts") { await resolveIds(st.config); await saveState(st); const posts = await recentPosts(st.config); return J({ ok: true, posts }); }
  if (body.action === "schedule") {
    const j = body.job || {};
    if (!j.at || (!j.image && !j.video)) return J({ error: "date ou média manquant" }, 400);
    st.scheduled = st.scheduled || [];
    st.scheduled.push({ id: Date.now().toString(36), at: j.at, label: (j.label || j.Facebook || j.Instagram || "").slice(0, 60), image: j.image || "", video: j.video || "", Facebook: j.Facebook || "", Instagram: j.Instagram || "", fb: j.fb !== false, ig: j.ig !== false, created: new Date().toISOString() });
    await saveState(st); return J({ ok: true, ...pub(st) });
  }
  if (body.action === "unschedule" && body.id) { st.scheduled = (st.scheduled || []).filter(j => j.id !== body.id); await saveState(st); return J({ ok: true, ...pub(st) }); }
  if (body.action === "run-scheduled") { await runScheduled(st); await saveState(st); return J({ ok: true, ...pub(st) }); }
  if (body.action === "post-fb-video") {
    await resolveIds(st.config);
    const r = await gpost(`/${st.config.fbPageId}/videos`, { file_url: body.video, description: body.text || "", title: body.title || "" }, st.config.fbPageToken);
    return J({ ok: true, fbVideoId: r.id });
  }
  if (body.action === "post-ig-video") {
    await resolveIds(st.config);
    if (!st.config.igPendingVideo) {
      const c = await gpost(`/${st.config.igUserId}/media`, { media_type: "REELS", video_url: body.video, caption: body.text || "", share_to_feed: "true" });
      st.config.igPendingVideo = c.id; await saveState(st);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      const r = await gget(`/${st.config.igPendingVideo}`, { fields: "status_code,status" });
      if (r.status_code === "FINISHED") {
        const pm = await gpost(`/${st.config.igUserId}/media_publish`, { creation_id: st.config.igPendingVideo });
        st.config.igPendingVideo = ""; await saveState(st);
        return J({ ok: true, done: true, igMediaId: pm.id });
      }
      if (r.status_code === "ERROR" || r.status_code === "EXPIRED") { st.config.igPendingVideo = ""; await saveState(st); return J({ error: "Instagram a refusé la vidéo : " + (r.status || r.status_code) }, 500); }
      await new Promise(r => setTimeout(r, 1500));
    }
    return J({ ok: true, done: false });
  }
  if (body.action === "audit") {
    await resolveIds(st.config);
    const q = (body.q || "momo|mohamed|marri|marry").toLowerCase();
    const re = new RegExp(q, "i");
    const out = { fb: [], ig: [], fbVideos: [], fbPhotos: [], page: null };
    out.page = await gget(`/${st.config.fbPageId}`, { fields: "about,description,bio,general_info,company_overview,mission,intro" }, st.config.fbPageToken).catch(e => ({ error: e.message }));
    let url = `/${st.config.fbPageId}/posts`; let params = { fields: "id,message,permalink_url,created_time,attachments{media_type,type}", limit: 100 };
    for (let i = 0; i < 6 && url; i++) {
      const r = await gget(url, params, st.config.fbPageToken);
      for (const p of r.data || []) if (re.test(p.message || "")) out.fb.push({ id: p.id, at: p.created_time, type: p.attachments?.data?.[0]?.media_type || p.attachments?.data?.[0]?.type || "", url: p.permalink_url, text: (p.message || "").slice(0, 300) });
      url = r.paging?.next ? r.paging.next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, "") : null; params = {};
    }
    for (const kind of ["videos", "photos"]) {
      let u = `/${st.config.fbPageId}/${kind}`; let pr = { fields: kind === "videos" ? "id,description,title,created_time,permalink_url,source" : "id,name,created_time,link,images", limit: 100, type: "uploaded" };
      for (let i = 0; i < 4 && u; i++) {
        const r = await gget(u, pr, st.config.fbPageToken);
        for (const m of r.data || []) { const t = (m.description || m.title || m.name || ""); if (re.test(t)) (kind === "videos" ? out.fbVideos : out.fbPhotos).push({ id: m.id, at: m.created_time, text: t.slice(0, 300), url: m.permalink_url || m.link, src: m.source || m.images?.[0]?.source }); }
        u = r.paging?.next ? r.paging.next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, "") : null; pr = {};
      }
    }
    let iu = `/${st.config.igUserId}/media`; let ip = { fields: "id,caption,media_type,media_url,permalink,timestamp", limit: 100 };
    for (let i = 0; i < 6 && iu; i++) {
      const r = await gget(iu, ip);
      for (const m of r.data || []) if (re.test(m.caption || "")) out.ig.push({ id: m.id, at: m.timestamp, type: m.media_type, url: m.permalink, src: m.media_url, text: (m.caption || "").slice(0, 300) });
      iu = r.paging?.next ? r.paging.next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, "") : null; ip = {};
    }
    return J(out);
  }
  if (body.action === "edit-fb" && body.id && typeof body.message === "string") {
    await resolveIds(st.config);
    await gpost(`/${body.id}`, { message: body.message }, st.config.fbPageToken);
    return J({ ok: true });
  }
  if (body.action === "delete-fb" && body.id) {
    await resolveIds(st.config);
    await gdelete(`/${body.id}`, st.config.fbPageToken);
    return J({ ok: true });
  }
  if (body.action === "post-fb") {
    await resolveIds(st.config);
    const fb = await gpost(`/${st.config.fbPageId}/photos`, { url: body.image, message: body.text || "" }, st.config.fbPageToken);
    return J({ ok: true, fbPostId: fb.post_id || fb.id });
  }
  if (body.action === "post-ig") {
    await resolveIds(st.config);
    if (!st.config.igPendingCustom) {
      const c = await gpost(`/${st.config.igUserId}/media`, { image_url: body.image, caption: body.text || "" });
      st.config.igPendingCustom = c.id; await saveState(st);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      const r = await gget(`/${st.config.igPendingCustom}`, { fields: "status_code,status" });
      if (r.status_code === "FINISHED") {
        const pm = await gpost(`/${st.config.igUserId}/media_publish`, { creation_id: st.config.igPendingCustom });
        st.config.igPendingCustom = ""; await saveState(st);
        return J({ ok: true, done: true, igMediaId: pm.id });
      }
      if (r.status_code === "ERROR") { st.config.igPendingCustom = ""; await saveState(st); return J({ error: "Instagram a refusé l'image : " + (r.status || "") }, 500); }
      await new Promise(r => setTimeout(r, 1500));
    }
    return J({ ok: true, done: false });
  }
  if (body.action === "launch-fb") {
    await resolveIds(st.config);
    const img = "https://bopassage.fr/img/jeu/lancement-carre.jpg";
    const fb = await gpost(`/${st.config.fbPageId}/photos`, { url: img, message: LAUNCH_TEXTS.Facebook }, st.config.fbPageToken);
    st.config = { ...st.config, fbPostId: fb.post_id || fb.id, fbPostIds: [...new Set([...(st.config.fbPostIds || []), fb.post_id || fb.id])] };
    for (const k of Object.keys(st.draws)) if (st.draws[k].pending && k.startsWith("Facebook")) delete st.draws[k];
    await saveState(st);
    return J({ ok: true, fbPostId: st.config.fbPostId, ...pub(st) });
  }
  if (body.action === "launch-ig") {
    await resolveIds(st.config);
    const img = "https://bopassage.fr/img/jeu/lancement-carre.jpg";
    if (!st.config.igPendingContainer) {
      const c = await gpost(`/${st.config.igUserId}/media`, { image_url: img, caption: LAUNCH_TEXTS.Instagram });
      st.config.igPendingContainer = c.id; await saveState(st);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      const r = await gget(`/${st.config.igPendingContainer}`, { fields: "status_code,status" });
      if (r.status_code === "FINISHED") {
        const pmedia = await gpost(`/${st.config.igUserId}/media_publish`, { creation_id: st.config.igPendingContainer });
        st.config = { ...st.config, igMediaId: pmedia.id, igMediaIds: [...new Set([...(st.config.igMediaIds || []), pmedia.id])], igPendingContainer: "" };
        for (const k of Object.keys(st.draws)) if (st.draws[k].pending && k.startsWith("Instagram")) delete st.draws[k];
        await saveState(st);
        return J({ ok: true, done: true, igMediaId: pmedia.id, ...pub(st) });
      }
      if (r.status_code === "ERROR") { st.config.igPendingContainer = ""; await saveState(st); return J({ error: "Instagram a refusé l'image : " + (r.status || "") }, 500); }
      await new Promise(r => setTimeout(r, 1500));
    }
    return J({ ok: true, done: false, message: "Instagram traite encore l'image…" });
  }
  if (body.action === "publish-launch") {
    await resolveIds(st.config);
    const ids = await publishLaunch(st.config, body.texts || LAUNCH_TEXTS, body.opts || {});
    st.config = { ...st.config, ...(ids.igMediaId ? { igMediaId: ids.igMediaId } : {}), ...(ids.fbPostId ? { fbPostId: ids.fbPostId } : {}) };
    for (const k of Object.keys(st.draws)) if (st.draws[k].pending) delete st.draws[k];
    await saveState(st);
    return J({ ok: true, ids, ...pub(st) });
  }
  if (body.action === "setCounts") { st.counts = { ...st.counts, ...body.counts, at: new Date().toISOString() }; await saveState(st); }
  return J({ ok: true, ...pub(st) });
}
