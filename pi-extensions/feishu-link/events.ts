/**
 * 云文档与任务 / 审批 / 妙记 / 纪要事件的接线（缺省都关）。别的块只经末尾返回的几个函数碰它；整块拿掉只需改装配处。
 * 云文档评论通知与画板事件（2026-12-04，实现在 docs.ts）：除了群/单聊消息，也要知道「本会话里分享过的云文档」上的评论和画板编辑。
 *   - 登记表：轮询拿到的所有消息（含基线、话题回复、回看扫描）和 feishu_send 发出的正文里的云文档链接，连同来源消息 id / 发送人 / 时间
 *     存进租约 docs（上限 200，淘汰最早）。wiki 链接用 `wiki +node-get` 解析成 obj_token（评论事件的 file_token 是实际文档 token）；
 *     docx 用 `api GET …/documents/<t>/blocks` 找 block_type=43 的画板；失败记原因、下次轮询重试，不阻塞轮询。
 *   - 事件源：`event consume drive.notice.comment_add_v1 --as user` 一个，`board.whiteboard.updated_v1 -p whiteboard_id=…` 每块画板一个
 *     （上限 20）。stdin 保持打开（unbounded consume 在 stdin EOF 时退出），stderr `[event] ready` 判就绪，退出后指数退避重启（≤ 5 分钟），
 *     停止只发 SIGTERM（画板订阅靠优雅退出退订，不用 SIGKILL）。**缺省关**（2026-12-11），目录 `.feishu-link/config.json` 写 `"docEvents": true` 或 PI_FEISHU_DOC_EVENTS=1 打开。
 *   - 过滤：文档不在登记表 / 本人写的评论 / 只有本人的画板编辑 → 丢弃。同一文档的评论在 PI_FEISHU_DOC_COALESCE_SEC（默认 30）秒内合并注入，
 *     同一画板 PI_FEISHU_BOARD_DEBOUNCE_SEC（默认 600）秒内只注入一次。
 *   - 上下文：指针优先、按需拉取——只注入文档指针（标题/token/链接/分享来源）+ 评论正文与原文片段（各 ≤300 字，
 *     `drive +batch-query-comments` / `+list-replies` 取，取不到只带 id），不注入全文，不拉画板内容；正文标明是外部内容。customType feishu-doc-event。
 *   - 已知限制：评论通知只覆盖「通知到本人」的评论（@我、回复我参与的线程），不是文档的全部评论；画板订阅需要本人对所在文档有「可管理」权限（2026-12-07 实测：对别人的文档可编辑、可读画板，订阅仍 2890005）
 *     （否则 exit 3）；应用长连接被别处占用（another event bus）或后台没开事件时只在 /feishu-status 和一次提醒里体现；
 *     事件在内存里去重/去抖，重启会话后画板去抖窗口重置。
 *   - 验证要点（2026-12-04）：本人的评论、本人改画板都会被过滤，只用自己账号测不出来，需要同事或 bot（`drive +add-comment --as bot`
 *     带 mention_user）来评论；改了代码的会话要重启才生效。
 * 任务 / 审批 / 妙记 / 会议纪要事件（2026-12-08，只收群或私聊里出现过的对象；
 *   实现在 objects.ts）：lark-cli 1.0.100 `event list` 里 IM 消息类事件仍只有 bot，消息继续轮询；用户身份可订的另加这四个：
 *   - 事件源（每种一个常驻 `event consume <key> --as user`，机制同评论通知：stdin 保持打开、`[event] ready` 判就绪、退避重启、只发 SIGTERM）：
 *     task.task.update_user_access_v2（V2 信封 event.{task_guid, event_types[]}）、
 *     approval.instance.status_changed_v4 -p subscription_type=INVOLVED_APPROVAL（平铺 instance_code / approval_code / status / start_user）、
 *     minutes.minute.generated_v1（minute_token / title）、vc.note.generated_v1（note_token = 纪要 Docx token、verbatim_token）。
 *     vc.meeting.* / vc.recording.* 不订。登记表里有该类对象才起对应订阅（纪要看文档登记表有没有 docx）。
 *     **缺省关**（2026-12-11），`"objEvents": true` 或 PI_FEISHU_OBJ_EVENTS=1 打开（与 docEvents 互不影响）。
 *   - 登记表：与文档同一处登记（轮询到的所有消息含话题回复 / 回看扫描，以及 feishu_send 发出的正文），解析任务 applink（/client/todo/{task|detail}?guid=）、
 *     任务卡片（<todo task_id=…>）、审批 applink（/client/mini_program/open?appId=审批应用&path=…instanceId=<instance_code>）、妙记（/minutes/<token>），
 *     存租约 objects（上限 200，淘汰最早，resume / 交接后保留）。会议纪要链接就是普通 /docx/ 链接，直接查 docs 登记表（note_token 或 verbatim_token 命中）。
 *   - 过滤：对象不在登记表 → 丢弃；能判断操作人且全是本人 → 丢弃；event_id 重复 → 丢弃。同一对象 PI_FEISHU_OBJ_COALESCE_SEC（默认同
 *     PI_FEISHU_DOC_COALESCE_SEC，30）秒内的事件合并成一条，事件类型去重计次。
 *   - 注入：customType feishu-object-event，只给指针（对象类型、标题——只用事件自带或登记表已有的、链接、事件类型、登记来源消息 id、只读查看命令），
 *     标明是外部内容，不拉详情。
 *   - 失败：后台没开事件 / 缺 scope / 无权限 → 停止该订阅、记租约 objDenied、只提醒一次，PI_FEISHU_OBJ_RETRY_H（默认 24）小时后再试，
 *     reload / 重开不重复提醒；其它失败按退避重启。都不影响消息轮询；/feishu-status 逐个显示就绪 / 重启中 / 未订阅及原因。
 *   - 已知限制：四种事件都没有操作人字段，本人自己改任务 / 审批也会注入（start_user 是发起人不是操作人，不用来过滤）；
 *     妙记 / 纪要是「生成」事件，通常发生在链接被分享进群之前，只有重新生成或先分享后生成时才会命中登记表；
 *     applink 短链（applink.feishu.cn/T…）、审批 bot 卡片、网页版审批链接解析不了，不登记；任务事件只覆盖「本人可见」的任务，
 *     审批只覆盖本人发起或审批的（INVOLVED_APPROVAL）。合并窗口在内存里，重启会话清空。
 *   - 未实测（2026-12-08）：本应用开发者后台四个事件都没开（consume 实测 rc=2 "not subscribed in console"），
 *     真实事件行的形状只按 `event schema` 核对、未见过真事件；任务卡片 `<todo task_id=…>` 的渲染形式按 lark-cli 二进制字符串推断。
 * 评论接口与事件形状的实测：
 *   评论接口实测返回 reply_list.replies[].content.elements[]
 *     （type=text_run / person / docs_link），挂在图片上的评论 quote 是 "[图片]"；comment_add 事件实测与按文档推断一致
 *     （bot 带 mention_user 的评论能触发；10 个会话的 consume 共用本地 bus，事件扇出到每个，只有登记了该文档的会话注入）。
 */
import { DOC_EVENT, OBJ_EVENT, cfg } from "./config.ts";
import { Consumer, MAX_BOARDS, admitBoard, admitComment, applyWikiResolve, boardTokens, commentDetail, extractDocLinks, formatBoard, formatComments, parseBoardEvent, parseCommentNotice, registerDocs, replyText, type CommentItem, type CommentNotice } from "./docs.ts";
import { label } from "./format.ts";
import type { Injector } from "./inject.ts";
import { deepFind, parseJson } from "./lark.ts";
import type { Lease } from "./lease.ts";
import type { Msg } from "./messages.ts";
import { Coalescer, OBJECT_SOURCES, admitObjectEvent, extractObjectLinks, formatObjectEvents, objectArgs, registerObjects, type ObjEvent, type ObjectSource } from "./objects.ts";
import type { People } from "./people.ts";
import type { Session } from "./session.ts";

/** 一次合并注入最多逐条取这么多条评论内容（其余只带 id） */
const MAX_COMMENT_FETCH = 10;
/** 对象事件订阅断开时的只读补查命令（按 EventKey） */
const GAP_HINT: Record<string, string> = {
	"task.task.update_user_access_v2": "lark-cli task tasks get --task-guid <登记的任务 guid> --as user",
	"approval.instance.status_changed_v4": "lark-cli approval instances get --instance-code <登记的审批实例> --as user",
	"minutes.minute.generated_v1": "lark-cli minutes +detail --minute-tokens <登记的妙记 token> --as user",
	"vc.note.generated_v1": "lark-cli docs +fetch --doc <纪要链接> --as user",
};

export type LinkEvents = ReturnType<typeof createLinkEvents>;

export function createLinkEvents(ses: Session, people: People, inj: Injector) {
	// —— 云文档事件 ——
	let driveC: Consumer | null = null;
	const boardCs = new Map<string, Consumer>();
	let boardsSkipped = 0;
	let deniedNew: string[] = []; // 本轮新发现无权限的画板，合并成一条提醒
	let deniedTimer: ReturnType<typeof setTimeout> | null = null;
	/** 文档 token → 合并窗口内的评论通知 */
	const pendingComments = new Map<string, { items: CommentNotice[]; timer: ReturnType<typeof setTimeout> }>();
	const boardLast = new Map<string, number>();
	let resolving: Promise<void> | null = null;
	let docEpoch = 0;
	// —— 任务 / 审批 / 妙记 / 会议纪要事件（2026-12-08）——
	const objCs = new Map<string, Consumer>();
	/** kind:id → 合并窗口内的事件；flush 时按当时的登记表再放行一次 */
	const objPending = new Coalescer<ObjEvent>(() => cfg.objCoalesceMs, (_k, evs) => flushObjects(evs));

	/**
	 * 登记消息里的云文档链接与任务 / 审批 / 妙记链接（按时间顺序，先分享的留来源）。
	 * 返回新增文档条数；新增对象时顺手补齐对象事件订阅。
	 */
	function noteLinks(cur: Lease, msgs: Msg[]): number {
		let added = 0;
		let objAdded = 0;
		for (const m of [...msgs].sort((a, b) => a.ms - b.ms)) {
			if (m.deleted) continue;
			const sender = m.senderId && m.senderId === people.selfId ? `${m.senderName}（本人）` : m.senderName;
			const links = extractDocLinks(m.content);
			if (links.length) added += registerDocs((cur.docs ??= []), links, { msgId: m.id, sender, ms: m.ms });
			const objs = extractObjectLinks(m.content);
			if (objs.length) objAdded += registerObjects((cur.objects ??= []), objs, { msgId: m.id, sender, ms: m.ms });
		}
		if ((objAdded || added) && ses.lease === cur) ensureObjectConsumers();
		return added;
	}

	const hasUnresolved = (cur: Lease) => (cur.docs ?? []).some((d) => d.pending || (d.type === "docx" && !d.boardsScanned));

	/** wiki 节点 → 实际文档；docx → 其中的画板。单飞，不占轮询锁；失败记在条目上、下次轮询再试。 */
	function resolveDocs(): Promise<void> {
		if (!cfg.docEvents) return Promise.resolve();
		resolving ??= doResolve()
			.catch(() => {})
			.finally(() => (resolving = null));
		return resolving;
	}

	async function doResolve(): Promise<void> {
		const cur = ses.lease;
		if (!cur?.docs) return;
		const docs = cur.docs;
		for (const d of docs.filter((x) => x.pending && x.nodeToken)) {
			const node = d.nodeToken!;
			const r = await ses.run(["wiki", "+node-get", "--node-token", node, "--as", "user", "--format", "json"], "", 20_000);
			const resp = parseJson(r.stdout);
			const obj = deepFind(resp, (k, v) => k === "obj_token" && typeof v === "string" && !!v);
			if (r.code !== 0 || !obj) {
				d.err = `wiki 解析失败：${(r.stderr || r.stdout).trim().slice(0, 150) || `rc=${r.code}`}`;
				continue;
			}
			const type = deepFind(resp, (k, v) => k === "obj_type" && typeof v === "string") ?? "docx";
			const title = deepFind(resp, (k, v) => k === "title" && typeof v === "string");
			applyWikiResolve(docs, node, { token: obj, type, title });
		}
		for (const d of docs.filter((x) => x.type === "docx" && !x.boardsScanned)) {
			const found: string[] = [];
			let pageToken = "";
			let err = "";
			for (let page = 0; page < 20; page++) {
				const params = JSON.stringify({ page_size: 500, ...(pageToken ? { page_token: pageToken } : {}) });
				const r = await ses.run(["api", "GET", `/open-apis/docx/v1/documents/${d.token}/blocks`, "--as", "user", "--params", params], "", 30_000);
				const resp = parseJson(r.stdout);
				if (r.code !== 0 || !resp || (resp.code !== undefined && resp.code !== 0) || resp.ok === false) {
					err = `画板扫描失败：${(r.stderr || r.stdout).trim().slice(0, 150) || `rc=${r.code}`}`;
					break;
				}
				found.push(...boardTokens(resp));
				const data = resp.data ?? resp;
				if (!data?.has_more || !data?.page_token) break;
				pageToken = String(data.page_token);
			}
			if (err) {
				d.err = err;
				continue;
			}
			d.boardsScanned = true;
			d.err = undefined;
			registerDocs(docs, found.map((t) => ({ token: t, type: "board", url: d.url })), { msgId: d.msgId, sender: d.sender, ms: d.ms });
			for (const t of found) {
				const b = docs.find((x) => x.token === t && x.type === "board");
				if (b && !b.parentDoc) b.parentDoc = d.token;
			}
		}
		if (ses.lease !== cur) return;
		ses.store.writeLease(cur);
		ensureConsumers();
	}

	/** 按登记表补齐 consume：评论通知一个，画板每块一个（前 MAX_BOARDS 块）；不再登记的画板停掉。 */
	function ensureConsumers(): void {
		if (!ses.lease) return;
		ensureObjectConsumers();
		if (!cfg.docEvents) return;
		const warn = (what: string) => (msg: string) => ses.notify(`飞书${what}订阅失败：${msg}（/feishu-status 查看，后台按退避重试）`, "warning");
		if (!driveC) {
			driveC = new Consumer("评论通知", ses.larkBin, ["event", "consume", "drive.notice.comment_add_v1", "--as", "user"], (o) => void onComment(o), warn("评论通知"), {
				onGap: inj.onGap("评论通知", "lark-cli drive +list-comments --url <登记的文档链接> --solved-status all --as user"),
			});
			driveC.start();
		}
		const now = Date.now();
		const boards = (ses.lease.docs ?? []).filter((d) => d.type === "board" && !(d.denied && now - d.denied < cfg.boardDeniedRetryMs));
		const want = boards.slice(0, MAX_BOARDS).map((b) => b.token);
		boardsSkipped = boards.length - want.length;
		for (const [t, c] of boardCs) {
			if (!want.includes(t)) {
				c.stop();
				boardCs.delete(t);
			}
		}
		for (const t of want) {
			if (boardCs.has(t)) continue;
			const onFail = (msg: string) => {
				if (!/权限不足/.test(msg)) return warn(`画板 ${t} `)(msg);
				// 无权限：记进登记表（重开/reload 后一段时间内不再订阅），提醒合并成一条
				const cur = ses.lease;
				const d = cur?.docs?.find((x) => x.token === t && x.type === "board");
				if (!cur || !d) return;
				d.denied = Date.now();
				ses.store.writeLease(cur);
				boardCs.get(t)?.stop();
				boardCs.delete(t);
				deniedNew.push(t);
				if (!deniedTimer) {
					deniedTimer = setTimeout(() => {
						deniedTimer = null;
						const n = deniedNew.length;
						deniedNew = [];
						if (n) ses.notify(`飞书 ${n} 块画板无管理权限，已停止订阅其编辑通知（${cfg.boardDeniedRetryMs / 3600_000}h 后再试；/feishu-status 查看）`, "warning");
					}, 3000);
					deniedTimer.unref?.();
				}
			};
			const bd = ses.lease.docs?.find((x) => x.token === t && x.type === "board");
			const c = new Consumer(`画板 ${t}`, ses.larkBin, ["event", "consume", "board.whiteboard.updated_v1", "-p", `whiteboard_id=${t}`, "--as", "user"], onBoard, onFail, {
				onGap: inj.onGap(`画板 ${t} 编辑通知`, `lark-cli docs +fetch --doc '${bd?.url ?? "<所属文档链接>"}' --as user`),
			});
			boardCs.set(t, c);
			c.start();
		}
	}

	/**
	 * 按登记表补齐对象事件的 consume：登记表里有这类对象才订阅（会议纪要看文档登记表里有没有 docx），每类一个。
	 * 后台没开事件 / 缺 scope / 无权限：停止该订阅、记进租约 objDenied、只提醒这一次；OBJ_DENIED_RETRY_MS 后（或新登记触发且已过期）再试。
	 * 其它失败沿用 Consumer 的退避重启，已知失败同样只提醒一次。不影响消息轮询。
	 */
	function ensureObjectConsumers(): void {
		const cur = ses.lease;
		if (!cfg.objEvents || !cur) return;
		const now = Date.now();
		for (const s of OBJECT_SOURCES) {
			const ex = objCs.get(s.key);
			if (ex && ex.state !== "stopped") continue;
			const denied = cur.objDenied?.[s.key];
			if (denied && now - denied.ms < cfg.objDeniedRetryMs) continue;
			if (ex) {
				ex.stop();
				objCs.delete(s.key);
			}
			if (!s.wanted(cur.objects ?? [], cur.docs ?? [])) continue;
			const epoch = docEpoch;
			const c: Consumer = new Consumer(
				s.name,
				ses.larkBin,
				objectArgs(s),
				(o) => void onObjectEvent(s, o),
				(msg) => {
					if (ses.lease !== cur || epoch !== docEpoch) return;
					if (c.state === "stopped") {
						// 配置类失败：记进租约，重开 / reload 后一段时间内不再订阅、不再提醒
						(cur.objDenied ??= {})[s.key] = { ms: Date.now(), msg };
						ses.store.writeLease(cur);
						ses.notify(`飞书${s.name}订阅失败：${msg}（${s.key}；已停止，${cfg.objDeniedRetryMs / 3600_000}h 后再试；不影响消息轮询）`, "warning");
					} else ses.notify(`飞书${s.name}订阅失败：${msg}（/feishu-status 查看，后台按退避重试）`, "warning");
				},
				{ what: "object", stopOnConfig: true, onGap: inj.onGap(s.name, GAP_HINT[s.key] ?? "lark-cli event list") },
			);
			objCs.set(s.key, c);
			if (denied) delete cur.objDenied![s.key];
			c.start();
		}
	}

	async function onObjectEvent(s: ObjectSource, obj: any): Promise<void> {
		const ev = s.parse(obj);
		if (!ev || !inj.claim(ev.eventId)) return;
		const cur = ses.lease;
		if (!cur) return inj.settle(ev.eventId);
		// 会议纪要对的是文档登记表；wiki 链接还在解析时先等它
		if (ev.kind === "note" && resolving) await resolving.catch(() => {});
		if (ses.lease !== cur) return inj.settle(ev.eventId);
		if (!admitObjectEvent(ev, cur.objects ?? [], cur.docs ?? [], people.selfId)) return inj.settle(ev.eventId);
		objPending.add(`${ev.kind}:${ev.id}`, ev);
	}

	function flushObjects(evs: ObjEvent[]): void {
		const cur = ses.lease;
		const ids = evs.map((e) => e.eventId);
		const a = cur && evs.length ? admitObjectEvent(evs[0], cur.objects ?? [], cur.docs ?? [], people.selfId) : null;
		if (!cur || !a) {
			for (const id of ids) inj.settle(id);
			return;
		}
		// 注入成功才记已见；失败进 outbox 下一轮重发（E2）
		inj.inject({
			key: `obj:${a.kind}:${a.id}:${ids.join(",")}`,
			customType: OBJ_EVENT,
			body: formatObjectEvents(a, evs, label(cur.kind, cur.chatName)),
			details: { kind: a.kind, chatId: cur.chatId, id: a.id, url: a.url, sourceMsg: a.msgId, events: evs.map((e) => ({ eventId: e.eventId, actions: e.actions })) },
			ids,
			firstMs: Date.now(),
			tries: 0,
		});
	}

	function objectStatus(l: Lease): string[] {
		const objs = l.objects ?? [];
		const n = (k: string) => objs.filter((o) => o.kind === k).length;
		const lines = [`登记对象：任务 ${n("task")}、审批 ${n("approval")}、妙记 ${n("minute")}（会议纪要按文档登记表）`];
		if (!cfg.objEvents) return [...lines, "对象事件：关（缺省关；目录配置 \"objEvents\": true 或 PI_FEISHU_OBJ_EVENTS=1 打开）"];
		const now = Date.now();
		for (const s of OBJECT_SOURCES) {
			const c = objCs.get(s.key);
			const d = l.objDenied?.[s.key];
			if (c && c.state !== "stopped") lines.push(c.describe());
			else if (d && now - d.ms < cfg.objDeniedRetryMs)
				lines.push(`${s.name}：未订阅（${d.msg}；${Math.ceil((cfg.objDeniedRetryMs - (now - d.ms)) / 3600_000)}h 后再试）`);
			else if (c) lines.push(c.describe());
			else lines.push(`${s.name}：未订阅（登记表里还没有这类对象）`);
		}
		return lines;
	}

	function stopDocEvents(): void {
		docEpoch++;
		for (const c of objCs.values()) c.stop();
		objCs.clear();
		objPending.clear();
		driveC?.stop();
		driveC = null;
		for (const c of boardCs.values()) c.stop();
		boardCs.clear();
		if (deniedTimer) clearTimeout(deniedTimer);
		deniedTimer = null;
		deniedNew = [];
		for (const p of pendingComments.values()) clearTimeout(p.timer);
		pendingComments.clear();
		boardLast.clear();
		boardsSkipped = 0;
	}

	function docStatus(l: Lease): string[] {
		const docs = l.docs ?? [];
		const boards = docs.filter((d) => d.type === "board");
		const errs = docs.filter((d) => d.err).map((d) => `${d.nodeToken ?? d.token}：${d.err}`);
		const lines = [`登记云文档 ${docs.length - boards.length} 篇（待解析 wiki ${docs.filter((d) => d.pending).length}），画板 ${boards.length} 块`];
		if (!cfg.docEvents) return [...lines, "文档事件：关（缺省关；目录配置 \"docEvents\": true 或 PI_FEISHU_DOC_EVENTS=1 打开）"];
		if (errs.length) lines.push(`解析失败 ${errs.length} 条（下次轮询重试）：${errs.slice(0, 3).join("；")}`);
		if (driveC) lines.push(driveC.describe());
		for (const c of boardCs.values()) lines.push(c.describe());
		const denied = boards.filter((d) => d.denied && Date.now() - d.denied < cfg.boardDeniedRetryMs).length;
		if (denied) lines.push(`画板 ${denied} 块无管理权限，未订阅（${cfg.boardDeniedRetryMs / 3600_000}h 后再试）`);
		if (boardsSkipped) lines.push(`另有 ${boardsSkipped} 块画板超过订阅上限 ${MAX_BOARDS}，未订阅`);
		return lines;
	}

	const whoIs = (id: string) => (id ? (id === people.selfId ? "本人" : (people.names.get(id) ?? id)) : "未知用户");

	async function onComment(obj: any): Promise<void> {
		const n = parseCommentNotice(obj);
		if (!n || !inj.claim(n.eventId)) return;
		const cur = ses.lease;
		if (!cur) return inj.settle(n.eventId);
		// wiki 链接还在解析时先等它：评论事件里是实际文档 token
		if (resolving && !(cur.docs ?? []).some((d) => d.token === n.fileToken)) await resolving.catch(() => {});
		if (ses.lease !== cur) return inj.settle(n.eventId);
		const d = admitComment(n, cur.docs ?? [], people.selfId);
		if (!d) return inj.settle(n.eventId);
		const p = pendingComments.get(d.token);
		if (p) {
			p.items.push(n);
			return;
		}
		const epoch = docEpoch;
		const timer = setTimeout(() => void flushComments(cur, d.token, epoch), cfg.coalesceMs);
		timer.unref?.();
		pendingComments.set(d.token, { items: [n], timer });
	}

	async function flushComments(cur: Lease, token: string, epoch: number): Promise<void> {
		const p = pendingComments.get(token);
		pendingComments.delete(token);
		const d = (cur.docs ?? []).find((x) => x.token === token && x.type !== "board");
		if (!p) return;
		if (!d || ses.lease !== cur || epoch !== docEpoch) {
			for (const n of p.items) inj.settle(n.eventId);
			return;
		}
		const items: CommentItem[] = [];
		for (const [i, n] of p.items.entries()) {
			const it: CommentItem = { n, who: whoIs(n.from), quote: "", text: "" };
			items.push(it);
			if (i >= MAX_COMMENT_FETCH || !n.commentId) continue;
			const type = n.fileType || d.type;
			try {
				const r = await ses.run(
					["drive", "+batch-query-comments", "--token", n.fileToken, "--type", type, "--comment-ids", n.commentId, "--as", "user", "--format", "json"],
					"",
					20_000,
				);
				const det = r.code === 0 ? commentDetail(parseJson(r.stdout), n.commentId, n.replyId, whoIs) : null;
				if (det) {
					it.quote = det.quote;
					it.text = det.text;
				}
				if (n.noticeType === "add_reply" && n.replyId && !det?.replyMatched) {
					const x = await ses.run(
						["drive", "+list-replies", "--token", n.fileToken, "--type", type, "--comment-id", n.commentId, "--page-size", "100", "--as", "user", "--format", "json"],
						"",
						20_000,
					);
					const t = x.code === 0 ? replyText(parseJson(x.stdout), n.replyId, whoIs) : "";
					if (t) it.text = t;
				}
			} catch {}
		}
		if (ses.lease !== cur || epoch !== docEpoch) {
			for (const n of p.items) inj.settle(n.eventId);
			return;
		}
		// 注入成功才记已见；失败进 outbox 下一轮重发（E2）
		inj.inject({
			key: `comment:${d.token}:${p.items.map((n) => n.eventId || n.commentId).join(",")}`,
			customType: DOC_EVENT,
			body: formatComments(d, items, label(cur.kind, cur.chatName)),
			details: { kind: "comment", chatId: cur.chatId, token: d.token, docType: d.type, sourceMsg: d.msgId, comments: p.items.map((n) => ({ commentId: n.commentId, replyId: n.replyId, from: n.from })) },
			ids: p.items.map((n) => n.eventId),
			firstMs: Date.now(),
			tries: 0,
		});
	}

	function onBoard(obj: any): void {
		const b = parseBoardEvent(obj);
		if (!b || !inj.claim(b.eventId)) return;
		const cur = ses.lease;
		if (!cur) return inj.settle(b.eventId);
		// 同一块画板已有一条等重发：并进那一条（去抖语义不变），送达时一起记已见
		const waiting = inj.outbox.find((x) => x.key === `board:${b.boardId}`);
		if (waiting) {
			if (b.eventId) waiting.ids.push(b.eventId);
			return;
		}
		const now = Date.now();
		const d = admitBoard(b, cur.docs ?? [], people.selfId, boardLast.get(b.boardId), now, cfg.boardDebounceMs);
		if (!d) return inj.settle(b.eventId);
		const parent = d.parentDoc ? (cur.docs ?? []).find((x) => x.token === d.parentDoc && x.type !== "board") : undefined;
		const others = b.operators.filter((o) => o !== people.selfId);
		const who = others.length ? [...new Set(others)].map(whoIs).join("、") : "未知用户";
		// 去抖时刻在注入成功后才记（E2）：失败进 outbox 下一轮重发
		inj.inject({
			key: `board:${b.boardId}`,
			customType: DOC_EVENT,
			body: formatBoard(d, parent, who, label(cur.kind, cur.chatName)),
			details: { kind: "board", chatId: cur.chatId, token: d.token, parentDoc: d.parentDoc, sourceMsg: d.msgId, operators: b.operators },
			ids: b.eventId ? [b.eventId] : [],
			firstMs: now,
			tries: 0,
			onOk: () => boardLast.set(b.boardId, Date.now()),
		});
	}

	/** 一轮轮询成功后：有新登记或还有没解析完的就去解析（不阻塞轮询） */
	function afterPoll(cur: Lease, newDocs: number): void {
		if (newDocs || hasUnresolved(cur)) void resolveDocs();
	}

	/** 本会话自己发出的正文：登记链接；返回的函数在租约写盘后调用，去解析、补订阅 */
	function noteSent(cur: Lease, msgId: string, body: string): () => void {
		const links = extractDocLinks(body);
		const newDocs = links.length ? registerDocs((cur.docs ??= []), links, { msgId, sender: "本会话（以本人身份）", ms: Date.now() }) : 0;
		const objs = extractObjectLinks(body);
		const newObjs = objs.length ? registerObjects((cur.objects ??= []), objs, { msgId, sender: "本会话（以本人身份）", ms: Date.now() }) : 0;
		return () => {
			if (newDocs) void resolveDocs();
			if (newObjs || newDocs) ensureObjectConsumers();
		};
	}

	return { noteLinks, afterPoll, noteSent, resolveDocs, start: ensureConsumers, stop: stopDocEvents, statusLines: (l: Lease): string[] => [...docStatus(l), ...objectStatus(l)] };
}
