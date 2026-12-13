// dsh-team-member-preset — Team 成员模式指派
//
// 用途：Team Lead 可以把任意成员会话切换到指定 agent preset（模式）；
// 成员创建时不指派 = 天然继承 Lead 的模式（宿主默认行为，本插件不改它）。
//
// 机制（全部一手核对过源码）：
//  · ctx.agentTeams.listMembers(agent) → TeamMemberView[]（含 id=SessionId、
//    name、role、status；experimental/agent-team/src/roster.ts L165-251）。
//    非成员会话抛 TEAM_NOT_MEMBER（roster.ts L76-82）→ 捕获转友好提示。
//  · Lead 行固定 { id: root.id, name: 'lead', role: 'lead' }（roster.ts L119-124），
//    caller 是 lead ⟺ leadRow.id === callerId（agent.session?.id ?? agent.id，
//    dsh-plan-auto L172 同款防御）。
//  · 成员 id 就是 SessionId，ctx.agents.get(id) 返回活体 Agent 或 undefined
//    （core/agent/src/index.ts L564-565）。
//  · 切换三步照搬 dsh-preset-hotswap（L55-68）：
//    turnBoundary 守卫（openTurnStartSeq 非 null 拒）→
//    presets.resolve(presetId)（404 带 available）→
//    presets.recompose(agent.ctx, id) + agent.session.append("agent-preset/selected")。
//  · 当前模式读取：sessionProjections.stateOf(session, "agentPreset")（软取，
//    preset-runtime-read 记忆条目；header 作冷启动兜底）。
//
// 权限与幂等：Lead-only；同一成员的连续切换按 sessionId 串行化（hotswap 同款
// switches Map）；重复指派同一模式 = recompose 幂等重绑（retain 语义，旧
// generation 按引用数保留）；切换失败不留半状态（recompose 抛错则 append 不执行）。
// 回滚：把成员切回原 preset id 即可（工具可逆），或禁用本插件（不影响宿主）。

export const name = "dsh-team-member-preset";
export const inject = ["tools", "agents", "agentTeams", "agentPresets", "sessionProjections", "commands", "sessionPersistence"];

const log = (...a) => console.log("[dsh-team-member-preset]", ...a);

function fail(code, message) {
	const e = new Error(message);
	e.code = code;
	return e;
}

// ── 命令目录空窗自愈 ─────────────────────────────────────────────
// 背景：ui-commands 的 directory 对「ready + 空数组」快照没有失效机制——
// 若 command.list RPC 恰好落在宿主命令注册表未就绪/被重绑的窗口，client
// 会把空快照永久缓存，斜杠命令菜单从此为空（宿主命令面稳定后没有任何
// 广播能纠正它）。preset 切换（recompose）正是会制造这种窗口的动作之一。
//
// 自愈手段（只用宿主公共 API，不动上游）：ctx.commands.register() 的
// register/dispose 都会经 ScopedLayers.notifyChange() 广播 'commands/change'
// （interaction/commands L263-267/L285-293；api/remotes L28 以 emit 模式把
// 该事件转发全部 client），client 收到后 invalidateAll() → 每个条目后台
// 重拉（directory.ts L62-64）→ 空快照被真数据覆盖。
//
// 判据与动作的时序：先 list 验空 → 确认空后才 register+dispose（自愈动作
// 在判定之后，不污染判据）；哨兵 register 与 dispose 在同一同步块内，
// dispose 置于 finally 保证必达；第二针后仍空 → console.warn 留痕（有界：
// 最多两针，不无限重试）。
export function apply(ctx) {
	const switches = new Map(); // sessionId -> Promise，串行化同一成员的连续切换

	let healSeq = 0;
	/** 注册+注销一个哨兵命令：两次合法的命令注册表变化 → 两次 commands/change 广播。 */
	function broadcastCommandsChange(tag) {
		const commands = ctx.commands;
		if (commands === undefined) return;
		const name = `team-preset-heal-${tag}-${++healSeq}`;
		let dispose = undefined;
		try {
			dispose = commands.register({
				name,
				description: `Internal sentinel to refresh command catalogs (${tag}); disappears immediately.`,
				handler: async () => ({ kind: "success", text: "heal sentinel" }),
			});
		} catch (error) {
			log("heal broadcast register failed:", error);
			return;
		} finally {
			// dispose 必达：哨兵只在同步间隙存在，异常也不残留全局命令
			try {
				dispose?.();
			} catch (error) {
				log("heal sentinel dispose failed:", error);
			}
		}
		log(`commands/change heal broadcast sent (${name})`);
	}

	/** 切换后延迟验证目标会话的命令目录；发现空窗就广播自愈（最多两针，有界）。 */
	function verifyCommandCatalog(agent, sessionId, label) {
		const commands = ctx.commands;
		if (commands === undefined) return;
		setTimeout(() => {
			let list;
			try {
				// 宿主内直调 CommandRuntime.list 是同步的（@Remote 是类型级标记，
				// bindTypertRemote 不改写方法体）；thenable 兼容双态防御。
				list = commands.list(agent);
				if (list !== null && typeof list === "object" && typeof list.then === "function") {
					list.then((resolved) => checkEmpty(resolved)).catch((error) => log("catalog verify rejected:", error));
					return;
				}
			} catch (error) {
				log("catalog verify skipped:", error?.message ?? error);
				return;
			}
			checkEmpty(list);
		}, 400);

		function checkEmpty(list) {
			if (!Array.isArray(list) || list.length > 0) return;
			log(`empty command catalog detected on ${label} (${sessionId}) — broadcasting heal`);
			broadcastCommandsChange(label);
			// 广播到 client 重拉有往返延迟；1.5s 后复验一次，仍空再补一针并留痕
			setTimeout(() => {
				try {
					const again = commands.list(agent);
					if (Array.isArray(again) && again.length === 0) {
						broadcastCommandsChange(`${label}-retry`);
						setTimeout(() => {
							try {
								const final = commands.list(agent);
								if (Array.isArray(final) && final.length === 0) {
									console.warn(`[dsh-team-member-preset] command catalog of "${label}" (${sessionId}) still empty after 2 heal rounds — manual refresh (switch mode once / Cmd+R) required`);
								}
							} catch { /* 会话可能已下线 */ }
						}, 1500);
					}
				} catch { /* 会话可能已下线 */ }
			}, 1500);
		}
	}

	function currentPresetOf(agent) {
		const proj = ctx.sessionProjections;
		if (proj !== undefined) {
			if (typeof proj.getProjections === "function") {
				try {
					const snap = proj.getProjections(agent.session, ["agentPreset"]);
					if (snap?.values?.agentPreset !== undefined) return snap.values.agentPreset ?? null;
				} catch {}
			}
			if (typeof proj.stateOf === "function") {
				const value = proj.stateOf(agent.session, "agentPreset");
				return value ?? null;
			}
		}
		return agent.session?.header?.agentPreset ?? null;
	}

	async function availablePresets() {
		try {
			const roster = await ctx.agentPresets.remoteExportList();
			return (roster?.presets ?? []).map((p) => p.id ?? p).filter((v) => typeof v === "string");
		} catch {
			return [];
		}
	}

	// ── inactive 成员的持久化指派 ────────────────────────────────
	// continuable 成员每轮结束即 quiescent teardown（活体消失），但它的
	// session log 还在。往 log append 一条 agent-preset/selected（seq 自带、
	// write 单写者、append 后 flush），成员下次唤醒/恢复时投影 replay 按
	// 终值挂载新模式——与官方「resumed session rebuilds the same one」语义一致。
	// 写入契约（真栈探针已实证）：seq 必须等于 stored next-seq（assertContiguous），
	// read 含自己已 append 的事件，SessionAlreadyOwnedError = 写所有权被占（成员恰在唤醒中）。
	async function persistAssignment(sessionId, memberName, wantedPreset) {
		const persistence = ctx.sessionPersistence;
		if (persistence === undefined) throw fail("unavailable", "sessionPersistence service absent");
		let handle;
		try {
			handle = await persistence.open(sessionId, "write");
		} catch (error) {
			if (error?.name === "SessionAlreadyOwnedError") {
				throw fail("session-busy", `成员 "${memberName}" 的会话正在唤醒/写入中，稍后重试（写所有权被占用）`);
			}
			throw fail("persist-open-failed", `打开会话存储失败: ${error?.message ?? error}`);
		}
		try {
			const all = await handle.read();
			const seqs = all.events.map((e) => e.seq);
			const nextSeq = seqs.length > 0 ? seqs[seqs.length - 1] + 1 : 0;
			// 幂等：最后一条 selected 已是目标 → 不重复追加（投影 last-wins，查末条足够）
			for (let i = all.events.length - 1; i >= 0; i--) {
				const e = all.events[i];
				if (e.type === "agent-preset/selected") {
					if (e.data?.agentPreset === wantedPreset) {
						return {
							changed: false,
							preset: wantedPreset,
							previous: wantedPreset,
							text: `成员 "${memberName}" 已是 ${wantedPreset}（持久化 log 末条即该选择），无需重复指派。`,
						};
					}
					break; // 末条 selected 是别的值 → 继续写入
				}
			}
			await handle.append([{
				type: "agent-preset/selected",
				seq: nextSeq,
				time: Date.now(),
				data: { agentPreset: wantedPreset },
			}]);
			await handle.flush();
			return {
				changed: true,
				preset: wantedPreset,
				previous: null,
				text: `已把 ${wantedPreset} 写入成员 "${memberName}" 的会话日志（seq ${nextSeq}）。它下次被唤醒/恢复时按投影终值挂载新模式（工具目录 / 技能 / 系统提示词段随之更新）。`,
			};
		} finally {
			try { await handle.close(); } catch { /* close 幂等 */ }
		}
	}

	/** 读 inactive 成员持久化 log 末条 selected 的值（只读 open，不与 write 争锁）。 */
	async function lastPersistedPreset(sessionId) {
		const persistence = ctx.sessionPersistence;
		if (persistence === undefined) return null;
		let handle;
		try {
			handle = await persistence.open(sessionId, "read");
		} catch {
			return null;
		}
		try {
			const all = await handle.read();
			for (let i = all.events.length - 1; i >= 0; i--) {
				const e = all.events[i];
				if (e.type === "agent-preset/selected") return e.data?.agentPreset ?? null;
			}
			return null;
		} catch {
			return null;
		} finally {
			try { await handle.close(); } catch { /* close 幂等 */ }
		}
	}

	async function assignPreset(callerAgent, targetName, presetId) {
		const teams = ctx.agentTeams;
		const presets = ctx.agentPresets;
		const agents = ctx.agents;
		if (teams === undefined || presets === undefined || agents === undefined) {
			throw fail("unavailable", "required services (agentTeams / agentPresets / agents) are absent");
		}

		// 1. 花名册；非 Team 会话的 agent 会抛 TEAM_NOT_MEMBER → 转友好提示
		let rows;
		try {
			rows = teams.listMembers(callerAgent);
		} catch (error) {
			const code = String(error?.code ?? "");
			const msg = String(error?.message ?? error);
			if (code.includes("NOT_MEMBER") || /not a member/i.test(msg)) {
				throw fail(
					"not-a-team",
					"当前会话不属于任何 Agent Team —— 先用 spawn_teammate 开团，再使用本工具",
				);
			}
			throw error;
		}

		// 2. Lead-only：Lead 行 id 必须等于 caller 的 sessionId
		const callerId = callerAgent.session?.id ?? callerAgent.id;
		const leadRow = rows.find((r) => r.role === "lead");
		if (leadRow === undefined || leadRow.id !== callerId) {
			throw fail("lead-only", "只有 Team Lead 可以指派成员模式（assign preset）");
		}

		// 3. 解析 target："lead" 或成员名
		const wanted = String(targetName ?? "").trim();
		const targetRow =
			wanted === "lead"
				? leadRow
				: rows.find((r) => r.role === "teammate" && r.name === wanted);
		if (targetRow === undefined) {
			const names = rows.map((r) => (r.role === "lead" ? "lead" : r.name)).join(", ");
			throw fail("target-not-found", `找不到成员 "${targetName}"（可用: ${names}）`);
		}

		// 4. 目标会话活体判定：活体走 recompose 即时切换；inactive（quiescent
		// teardown 已卸载）走持久化通道——直接往它的 session log append 一条
		// agent-preset/selected，成员下次唤醒/恢复时投影 replay 按终值挂载新模式。
		const targetAgent = agents.get(targetRow.id);

		// 5. 只读：省略 preset → 报告当前模式 + 可用列表
		if (presetId === undefined || presetId === null || String(presetId).trim() === "") {
			let current;
			if (targetAgent !== undefined) {
				current = currentPresetOf(targetAgent);
			} else {
				current = await lastPersistedPreset(targetRow.id);
			}
			const available = await availablePresets();
			return {
				target: targetRow.name,
				changed: false,
				preset: current,
				status: targetRow.status,
				available,
				text: `成员 "${targetRow.name}" 当前模式: ${current ?? "（无，未挂任何 preset）"}。可用模式: ${available.join(", ") || "（未知）"}。要指派请带 preset 参数。`,
			};
		}

		// 6. 切换
		const wantedPreset = String(presetId).trim();
		// 运行时断言（上游不校验该事件 data 形状，写入方负责）
		if (typeof wantedPreset !== "string" || wantedPreset.length === 0) {
			throw fail("bad-preset", `preset 必须是非空字符串，收到 ${JSON.stringify(presetId)}`);
		}

		// 6a. inactive 成员：持久化通道（不需要活体）
		if (targetAgent === undefined) {
			const result = await persistAssignment(targetRow.id, targetRow.name, wantedPreset);
			return {
				target: targetRow.name,
				changed: result.changed,
				preset: result.preset,
				previous: result.previous,
				text: result.text,
			};
		}

		// 6b. 活体成员：串行 → turnBoundary 守卫 → resolve → recompose → append
		const before = currentPresetOf(targetAgent);
		const prev = switches.get(targetRow.id) ?? Promise.resolve();
		const turn = prev.then(async () => {
			const boundary =
				ctx.agents?.turnBoundaryOf?.(targetAgent.session) ??
				ctx.sessionProjections?.stateOf?.(targetAgent.session, "turnBoundary");
			if (
				boundary !== undefined && boundary !== null &&
				boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined
			) {
				throw fail("turn/open", `成员 "${targetRow.name}" 有轮次正在进行；等它空闲后再切模式`);
			}
			try {
				await presets.resolve(wantedPreset);
			} catch (error) {
				const avail = error?.details?.available;
				throw fail(
					"agent-preset/not-found",
					`未知模式: ${wantedPreset}${Array.isArray(avail) ? `（可用: ${avail.join(", ")}）` : ""}`,
				);
			}
			const preset = await presets.recompose(targetAgent.ctx, wantedPreset);
			targetAgent.session.append("agent-preset/selected", { agentPreset: preset.id });
			return preset.id;
		});
		switches.set(targetRow.id, turn.catch(() => {}));
		const newPreset = await turn;
		// 切换后验证目标成员的命令目录，空窗即广播自愈（见文件头注释）
		verifyCommandCatalog(targetAgent, targetRow.id, targetRow.name);
		log(`member "${targetRow.name}" (${targetRow.id}) preset: ${String(before)} -> ${newPreset}`);
		return {
			target: targetRow.name,
			changed: true,
			preset: newPreset,
			previous: before,
			text: `已把成员 "${targetRow.name}" 从 ${String(before ?? "（无）")} 切到 ${newPreset}。它下一轮请求即用新模式（工具目录 / 技能 / 系统提示词段随之更新）。`,
		};
	}

	ctx.tools.register({
		name: "team_assign_preset",
		description:
			"Assign an agent preset (mode) to one Agent Team member session. Team Lead only. " +
			"Members created without an assignment inherit the Lead's preset automatically — use this tool to override per member. " +
			"Omit `preset` to read the member's current mode and the available list. " +
			"The target member must be idle (no running turn) and its session must be live; wake it with send_message first if needed. " +
			"The change takes effect on the member's next request (tools, skills and system-prompt sections rebind). " +
			"Not for: sessions outside an Agent Team (it refuses), or switching your own session — use the UI preset switcher for that.",
		parameters: {
			type: "object",
			properties: {
				target: {
					type: "string",
					description: 'Member name as returned by list_agents (its target), or "lead".',
				},
				preset: {
					type: "string",
					description:
						"Preset id to assign (e.g. video / standard / writing — see the available list). Omit to read the current mode only.",
				},
			},
			required: ["target"],
			additionalProperties: false,
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					text: { type: "string" },
					changed: { type: "boolean" },
					target: { type: "string" },
					preset: { oneOf: [{ type: "string" }, { type: "null" }] },
				},
				required: ["text", "changed", "target"],
			},
			render: (_args, value) => [{ type: "text", text: value.text }],
		},
		async execute(args, exec) {
			const agent = exec === null || typeof exec !== "object" ? undefined : exec.agent;
			if (agent === undefined || agent === null) {
				throw fail("no-agent", "tool run context has no live agent");
			}
			try {
				const result = await assignPreset(agent, args.target, args.preset);
				return { text: result.text, changed: result.changed, target: result.target, preset: result.preset ?? null };
			} catch (error) {
				if (error !== null && typeof error === "object" && typeof error.code === "string") throw error;
				log("assign failed:", error);
				throw fail("assign-failed", String(error?.message ?? error));
			}
		},
	});

	log("team_assign_preset registered (Host layer, all presets)");
}
