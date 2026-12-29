'use strict';
'require form';
'require network as netmodel';
'require poll';
'require rpc';
'require ui';
'require uci';
'require view';

const status = rpc.declare({ object: 'blcu-portal', method: 'status', params: [ 'interface' ], reject: true });
const accountSummary = rpc.declare({ object: 'blcu-portal', method: 'account', params: [ 'interface' ], reject: true });
const credentials = rpc.declare({
	object: 'blcu-portal',
	method: 'credentials',
	params: [ 'account', 'password' ],
	reject: true
});
const readLogs = rpc.declare({ object: 'blcu-portal', method: 'logs', nobatch: true, reject: true });
const updateState = rpc.declare({ object: 'blcu-portal', method: 'update', reject: true });
const checkUpdate = rpc.declare({ object: 'blcu-portal', method: 'check-update', reject: true });
const poolState = rpc.declare({ object: 'blcu-portal', method: 'pool', reject: true });
const poolSave = rpc.declare({
	object: 'blcu-portal', method: 'pool-save',
	params: [ 'interface', 'account', 'password', 'enabled', 'server_ip', 'nas_ip' ], reject: true
});
const poolRemove = rpc.declare({
	object: 'blcu-portal', method: 'pool-remove', params: [ 'interface' ], reject: true
});
const setPreference = rpc.declare({
	object: 'blcu-portal', method: 'prefer-ipv6', params: [ 'enabled' ], reject: true
});
const ipv6State = rpc.declare({ object: 'blcu-portal', method: 'ipv6', nobatch: true, reject: true });
const login = rpc.declare({ object: 'blcu-portal', method: 'login', params: [ 'interface' ], reject: true });

const logout = rpc.declare({ object: 'blcu-portal', method: 'logout', params: [ 'interface' ], reject: true });
const resume = rpc.declare({ object: 'blcu-portal', method: 'resume', params: [ 'interface' ], reject: true });

async function sessionAction(paused, name) {
	if (!paused && !window.confirm(name + ' · ' + _('退出此上联的校园网会话？自动认证将暂停，远程连接可能中断。')))
		return null;
	const result = await (paused ? resume(name) : logout(name));
	if (!result.ok)
		throw new Error(result.message);
	return result;
}

function showError(error) {
	ui.addNotification(null, E('p', {}, [ error.message || String(error) ]));
}

function toolbar(...items) {
	return E('div', { class: 'blcu-actions' }, items);
}

function field(label, input) {
	const id = 'blcu-' + input.getAttribute('aria-label').replace(/\s+/g, '-');
	input.id = id;
	return E('div', { class: 'cbi-value' }, [
		E('label', { class: 'cbi-value-title', for: id }, label),
		E('div', { class: 'cbi-value-field' }, input)
	]);
}

function scrollTable(table) {
	return E('div', { class: 'blcu-scroll', tabindex: 0 }, table);
}

function action(context, title, handler, style = 'action') {
	return E('button', {
		type: 'button',
		class: 'cbi-button cbi-button-' + style,
		click: ui.createHandlerFn(context, handler)
	}, title);
}

function panel(section, tab, name, title, ...nodes) {
	const option = section.taboption(tab, form.DummyValue, name, title);
	option.renderWidget = () => E('div', { class: 'blcu-panel' }, nodes);
}

function rows(entries) {
	return entries.map(([ label, value ]) => E('tr', { class: 'tr' }, [
		E('th', { class: 'td', scope: 'row' }, label),
		E('td', { class: 'td' }, [ value != null && value !== '' ? String(value) : '—' ])
	]));
}

function infoTable() {
	return E('table', { class: 'table blcu-info' });
}

function upstreamTable(uplinks) {
	const titles = [ _('上联接口'), _('IPv6 地址'), _('默认路由'), _('委派前缀（PD）'), _('IPv6 DNS') ];
	const row = (cells, empty = false) => E('div', { class: empty ? 'v6-row v6-empty' : 'v6-row', role: 'row' }, cells);
	const header = row(titles.map(title => E('div', { role: 'columnheader' }, title)));
	const values = (items, empty = '—') => items.length
		? E('div', {}, items.map(value => E('div', {}, [ String(value) ]))) : empty;
	const body = uplinks.map(link => {
		const addresses = link.addresses || [];
		const prefixes = (link.prefixes || []).map(item => item.prefix);
		const ready = link.up && addresses.length && link.default_route;
		const state = !link.up ? _('接口未连接') : ready ? _('已连接') :
			!addresses.length ? _('无 IPv6 地址') : _('无默认路由');
		const iface = E('div', { class: 'v6-iface', title: link.device || '' }, [ link.interface ]);
		const indicator = E('div', { class: 'v6-state' + (ready ? ' v6-ready' : addresses.length ? ' v6-wait' : '') }, state);
		return row([
			E('div', { class: 'v6-cell', role: 'rowheader' }, [ iface, indicator ]),
			...[ values(addresses), link.default_route ? _('已配置') : '—',
				values(prefixes, ready ? _('未获得') : '—'), values(link.dns || []) ].map((value, i) =>
				E('div', { class: 'v6-cell', role: 'cell' }, [
					E('span', { class: 'v6-key', 'aria-hidden': 'true' }, i === 2 ? _('委派前缀') : titles[i + 1]), value
				]))
		], !addresses.length && !link.default_route && !prefixes.length && !(link.dns || []).length);
	});
	return E('div', { class: 'v6-upstreams', role: 'table', 'aria-label': _('上游 IPv6') }, [ header, ...body ]);
}

function prefixKey(upstream, prefix) {
	return [upstream.interface, prefix.class, prefix.prefix].join('|');
}

function pathLabel(path) {
	const statuses = { online: _('已认证'), offline: _('未认证'), unknown: _('待确认') };
	const text = ['IPv' + path.family, statuses[path.state] || statuses.unknown];
	if (path.message)
		text.push(path.message);
	return text.join(' · ');
}

function statusRows(data) {
	const endpoint = data.endpoint || {};
	const address = endpoint.remote || data.server_ip;
	return rows([
		[ _('地址族状态'), (data.paths || []).map(pathLabel).join(' / ') ],
		[ _('实际设备'), data.device ],
		[ _('接口 MAC'), data.mac ],
		[ _('IPv4 地址'), (data.ipv4 || []).join(', ') ],
		[ _('IPv6 地址'), (data.ipv6 || []).join(', ') ],
		[ _('认证服务器地址'), address ],
		[ _('接入网关 IP 地址'), data.nas_ip ],
		[ _('在线检测 TCP 端口'), endpoint.port || data.status_port ],
		[ _('登录 TCP 端口'), data.login_port ]
	]);
}

function traffic(value) {
	if (value == null || value === '')
		return null;
	return String(value) === '-1' ? _('不限量') : value + ' MB';
}

const billingUnits = { MiB: 1, GiB: 1024 };

function nonnegativeDecimal(value) {
	if (typeof value === 'string') {
		value = value.trim();
		if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value))
			return null;
		value = Number(value);
	}
	return Number.isFinite(value) && value >= 0 ? value : null;
}

function monthlyFee(usageMiB, settings) {
	const free = nonnegativeDecimal(settings.billing_free);
	const price = nonnegativeDecimal(settings.billing_price);
	const freeUnit = billingUnits[settings.billing_free_unit || 'GiB'];
	const priceUnit = billingUnits[settings.billing_price_unit || 'GiB'];
	const capValue = settings.billing_cap;
	const cap = capValue == null || capValue === '' ? Infinity : nonnegativeDecimal(capValue);
	if (free == null || price == null || cap == null || !freeUnit || !priceUnit)
		return _('未配置有效的计费规则');

	const used = nonnegativeDecimal(usageMiB);
	if (used == null)
		return null;

	const billable = Math.max(0, used / priceUnit - free * (freeUnit / priceUnit));
	const total = price === 0 ? 0 : Math.min(billable * price, cap);
	return Number.isFinite(total) ? total.toLocaleString(undefined, {
		minimumFractionDigits: 2, maximumFractionDigits: 2
	}) + ' 元' : null;
}

function accountRows(data, settings) {
	return rows([
		[ _('在线终端数'), data.online_devices ],
		[ _('账户余额'), data.balance == null ? null : data.balance + ' 元' ],
		[ _('已用流量'), traffic(data.use_flow) ],
		[ _('预估本月费用'), monthlyFee(data.use_flow, settings) ],
		[ _('剩余流量'), traffic(data.remain_flow) ],
		[ _('套餐流量'), traffic(data.give_flow) ],
		[ _('当前套餐'), data.curr_group ],
		[ _('套餐到期日'), data.due_date ],
		[ _('下周期套餐'), data.next_group ]
	]);
}

return view.extend({
	load() {
		return Promise.all([
			poolState().catch(() => ({})),
			netmodel.getNetworks().catch(() => [])
		]);
	},

	render([current, availableNetworks]) {
		const map = new form.Map('blcu-portal', _('北语校园网'));
		const section = map.section(form.NamedSection, 'main', 'portal');
		section.tab('status', _('连接状态'));
		section.tab('connections', _('连接'));
		section.tab('pool', _('账号池'));
		section.tab('ipv6', 'IPv6');
		section.tab('billing', _('流量计费'));
		section.tab('logs', _('日志'));
		section.tab('settings', _('设置'));

		const links = E('div', { class: 'blcu-links' });
		const overview = E('strong', { role: 'status' }, _('正在读取上联…'));
		const feedback = E('p', { role: 'status', class: 'blcu-feedback' });
		const usage = infoTable();
		const accountTitle = E('h3', {}, _('校园网账户'));
		const accountMessage = E('p', { role: 'status', class: 'blcu-feedback' });
		let selected = '', latestAccount = {}, accountRequest = 0, revision = 0;
		let liveLinks = [];
		const renderAccount = () => {
			const settings = uci.get('blcu-portal', 'main') || {};
			usage.replaceChildren(...accountRows(latestAccount, settings));
		};
		const refreshAccount = async (name = selected) => {
			const id = ++accountRequest;
			selected = name;
			accountTitle.textContent = _('校园网账户') + (name ? ' · ' + name : '');
			latestAccount = {};
			usage.replaceChildren();
			accountMessage.textContent = name ? _('正在读取账户…') : _('暂无可查询的在线账户');
			if (!name)
				return;
			try {
				let data = await accountSummary(name);
				if (id !== accountRequest)
					return;
				const source = liveLinks.find(row => row.interface === name);
				// The IPv6 Portal may authenticate successfully but omit billing data.
				const alternate = source && source.account && liveLinks.find(row =>
					row.interface !== name && row.account === source.account && row.ipv4 && row.ipv4.length);
				if (data.message && alternate) {
					const fallback = await accountSummary(alternate.interface);
					if (id !== accountRequest)
						return;
					if (!fallback.message) {
						data = fallback;
						accountTitle.textContent = _('校园网账户') + ' · ' + name +
							'（' + _('账户数据来自同账号的') + ' ' + alternate.interface + '）';
					}
				}
				if (id !== accountRequest)
					return;
				latestAccount = data;
				renderAccount();
				accountMessage.textContent = data.message || '';
			} catch (error) {
				if (id === accountRequest)
					accountMessage.textContent = _('账户信息查询失败');
			}
		};
		const pending = new Set();
		const operate = async (data, authenticate) => {
			const name = data.interface;
			if (pending.has(name))
				return;
			pending.add(name);
			try {
				const result = authenticate ? await login(name) : await sessionAction(data.paused, name);
				if (!result)
					return;
				feedback.textContent = name + ' · ' + result.message;
				if (result.ok && !data.paused)
					await new Promise(resolve => window.setTimeout(resolve, 2500));
				await refreshStatus(true);
			} catch (error) {
				showError(error);
			} finally {
				pending.delete(name);
			}
		};
		const renderLink = data => {
			const name = data.interface;
			const states = {
				online: [ _('已认证'), '#90ee90' ], partial: [ _('部分在线'), '#ffda83' ],
				mismatch: [ _('在线账号不符'), '#ffda83' ], offline: [ _('未认证'), '#f5a0a0' ],
				disabled: [ _('已停用'), '#c6cbd2' ], unknown: [ _('待确认'), '#c6cbd2' ]
			};
			const [ label, color ] = states[data.state] || states.unknown;
			const icon = /^(phy|wlan|wl)/.test(data.device || '') ? 'wifi' : 'ethernet';
			const box = E('div', { class: 'ifacebox' }, [
				E('div', { class: 'ifacebox-head', style: 'background-color:' + color + ';color:#243042' },
					E('strong', {}, [ name ])),
				E('div', { class: 'ifacebox-body' }, [
					data.device ? E('img', { src: L.resource('icons/' + icon + '.svg'), alt: '', width: 30 }) : '',
					E('div', {}, [ data.device || '—' ])
				])
			]);
			const facts = E('div', { class: 'blcu-facts' });
			const fact = (title, value) => facts.append(E('div', {}, [ E('strong', {}, title + '：'), String(value) ]));
			fact(_('认证状态'), label);
			if (data.message && (!data.ok || data.state === 'partial'))
				facts.append(E('div', {}, [ data.message ]));
			if (data.last_error)
				fact(_('上次认证失败'), [ data.error_time, data.last_error ].filter(Boolean).join(' · '));
			if (data.account)
				fact(_('绑定账号'), data.account);
			if (data.state !== 'disabled')
				fact(_('自动认证'), data.paused ? _('已暂停') :
					data.pooled || uci.get('blcu-portal', 'main', 'enabled') === '1' ? _('已启用') : _('未启用'));
			for (const family of [ 'ipv4', 'ipv6' ])
				if (data[family] && data[family].length)
					fact(family === 'ipv4' ? 'IPv4' : 'IPv6', data[family].join(', '));
			if (data.last_login)
				fact(_('上次登录成功'), data.last_login);
			const details = infoTable();
			details.replaceChildren(...statusRows(data));
			const more = E('details', {}, [ E('summary', {}, _('接口与认证服务器详情')), details ]);
			more.open = expanded.has(name);
			more.addEventListener('toggle', () => {
				if (more.isConnected)
					more.open ? expanded.add(name) : expanded.delete(name);
			});
			facts.append(more);
			const auth = action(this, _('单次认证'), () => operate(data, true), 'apply');
			auth.disabled = !!data.paused || !(data.paths || []).some(path => path.state === 'offline') ||
				data.state === 'mismatch';
			const exit = action(this, data.paused ? _('恢复认证') : _('退出登录'),
				() => operate(data, false), data.paused ? 'action' : 'remove');
			exit.disabled = data.state === 'disabled' || (!data.paused && !data.ok);
			const account = action(this, _('账户详情'), async () => {
				await refreshAccount(name);
				if (selected === name)
					accountTitle.scrollIntoView({ block: 'nearest' });
			});
			account.disabled = !data.ok;
			return E('div', { class: 'blcu-link', role: 'group', 'aria-label': name }, [
				box, facts, toolbar(auth, exit, account)
			]);
		};
		const expanded = new Set();
		const refreshStatus = async (reloadAccount = false, config = null) => {
			const id = ++revision;
			try {
				const pool = config || await poolState();
				const list = pool.enabled ? (pool.entries || []).map(entry => ({ ...entry, pooled: true })) : [];
				if (!pool.exclusive && pool.fallback_interface)
					list.unshift({ interface: pool.fallback_interface, enabled: true });
				const results = await Promise.all(list.map(async entry => {
					if (!entry.enabled)
						return { ...entry, state: 'disabled' };
					try {
						const data = await status(entry.interface);
						if (data.interface !== entry.interface)
							return { ...entry, state: 'unknown', message: data.message || _('接口状态不匹配') };
						return { ...entry, ...data };
					} catch (error) {
						return { ...entry, state: 'unknown', message: _('状态查询失败，请重试') };
					}
				}));
				if (id !== revision)
					return;
				const online = results.filter(data => data.ok);
				liveLinks = online;
				overview.textContent = _('已认证') + ' ' + online.length + ' / ' + list.filter(row => row.enabled).length +
					(pool.version ? ' · v' + pool.version : '');
				links.replaceChildren(...results.map(renderLink));
				if (!list.length)
					links.append(E('p', {}, _('请在「账号池」添加上联绑定。')));
				const preferred = online.find(row => row.interface === selected) ||
					online.find(row => row.ipv4 && row.ipv4.length) || online[0];
				const name = preferred ? preferred.interface : '';
				if (reloadAccount || selected !== name)
					await refreshAccount(name);
			} catch (error) {
				if (id !== revision)
					return;
				overview.textContent = _('读取上联失败，请刷新重试');
				links.replaceChildren();
				await refreshAccount('');
			}
		};
		const refresh = action(this, _('刷新状态'), () => refreshStatus(true));

		const layout = E('style', {}, `
			.blcu-panel { width:100%; min-width:0 }
			.blcu-actions { display:flex; flex-wrap:wrap; align-items:center; gap:.5em; margin:.5em 0 }
			.blcu-links .blcu-link { display:grid; grid-template-columns:minmax(8em,1fr) minmax(0,2fr) minmax(14em,1.25fr); gap:1em; align-items:center; padding:1em; border-bottom:1px solid rgba(128,128,128,.28) }
			.blcu-links .blcu-link:nth-child(odd) { background:rgba(128,128,128,.065) }
			.blcu-link .ifacebox { justify-self:center; text-align:center; min-width:8em; max-width:100%; overflow-wrap:anywhere; border-radius:.35em; overflow:hidden }
			.blcu-link .ifacebox-head { padding:.25em .75em }
			.blcu-link .ifacebox-body { padding:.6em }
			.blcu-link .blcu-actions { justify-content:flex-end }
			.blcu-facts { line-height:1.55; overflow-wrap:anywhere; min-width:0 }
			.blcu-facts summary { cursor:pointer; margin-top:.25em }
			@media (max-width:1050px) {
				.blcu-links .blcu-link { grid-template-columns:9em minmax(0,1fr) }
				.blcu-link .blcu-actions { grid-column:1/-1; justify-content:center }
			}
			@media (max-width:600px) {
				.blcu-links .blcu-link { grid-template-columns:minmax(0,1fr); padding:.75em .25em }
			}
			.blcu-scroll { max-width:100%; overflow-x:auto }
			.blcu-scroll .td { white-space:nowrap }
			.blcu-info { width:100%; table-layout:fixed }
			.blcu-info .td { text-align:left; overflow-wrap:anywhere; white-space:normal }
			.blcu-info th.td { width:35% }
			.blcu-panel select, .blcu-editor input { max-width:100% }
			.blcu-panel .cbi-value-field, .blcu-editor .cbi-value-field { min-width:0 }
			@media (max-width:600px) {
				.blcu-panel .cbi-value label.cbi-value-title, .blcu-editor .cbi-value label.cbi-value-title { flex-basis:100%; box-sizing:border-box; text-align:left }
				.blcu-panel .cbi-value-field, .blcu-editor .cbi-value-field { flex:1 1 100%; margin-left:0 }
				.blcu-panel input, .blcu-panel select, .blcu-editor select, .blcu-editor input { max-width:100%; box-sizing:border-box }
			}
			.blcu-panel p:empty { display:none }
			#blcu-logs { width:100%; line-height:1.55; text-align:left; container-type:inline-size }
			#blcu-logs [hidden], #blcu-logs .log-message:empty { display:none !important }
			#blcu-logs .log-top, #blcu-logs .log-pager { display:flex; align-items:center; gap:.6rem; flex-wrap:wrap }
			#blcu-logs .log-top { margin-bottom:.8rem }
			#blcu-logs .log-top strong { margin-right:auto }
			#blcu-logs .log-pager { justify-content:flex-end; margin-top:.8rem }
			#blcu-logs select, #blcu-logs button { min-width:0; width:auto; margin:0; float:none; font-size:.9rem }
			#blcu-logs .log-message { padding:.65rem 0 }
			#blcu-logs .log-table { width:100%; margin:0; border-collapse:collapse; font-size:.9rem }
			#blcu-logs .log-table th, #blcu-logs .log-table td { text-align:left; padding:.6rem .75rem; line-height:1.5; border:0; border-bottom:1px solid rgba(128,138,155,.22); white-space:nowrap }
			#blcu-logs .log-table th { background:rgba(128,138,155,.09); font-weight:600 }
			#blcu-logs .log-table td:last-child { white-space:normal; overflow-wrap:anywhere; width:44% }
			#blcu-logs [data-event=success] td:nth-child(4) { color:#199869 }
			#blcu-logs [data-event$=failed] td:nth-child(4) { color:#db4659 }
			@container (max-width: 49rem) {
				#blcu-logs .log-top strong { width:100% }
				#blcu-logs .log-top, #blcu-logs .log-pager { justify-content:space-between }
				#blcu-logs .log-table, #blcu-logs tbody { display:block }
				#blcu-logs .log-table thead { display:none }
				#blcu-logs .log-table tr { display:grid; grid-template-columns:1fr auto auto; gap:.3rem .7rem; padding:.7rem 0; border-top:1px solid rgba(128,138,155,.25) }
				#blcu-logs .log-table td, #blcu-logs .log-table td:last-child { display:block; padding:0; border:0; width:auto; white-space:normal; overflow-wrap:anywhere }
				#blcu-logs .log-table td:first-child { grid-column:1/-1; opacity:.8 }
				#blcu-logs .log-table td:nth-child(4) { grid-row:2; grid-column:1; font-weight:600 }
				#blcu-logs .log-table td:last-child { grid-column:1/-1 }
			}
			#blcu-v6 { --line:rgba(128,138,155,.22); --subtle:rgba(128,138,155,.075); width:100%; min-width:0; line-height:1.55; text-align:left; container-type:inline-size }
			#blcu-v6 * { box-sizing:border-box }
			#blcu-v6 [hidden], #blcu-v6 .v6-note:empty { display:none !important }
			#blcu-v6 .v6-group { padding:1.15rem 0; display:grid; gap:.75rem; grid-template-columns:minmax(0,1fr) }
			#blcu-v6 .v6-group:first-child { padding-top:0 }
			#blcu-v6 .v6-group + .v6-group { border-top:1px solid var(--line) }
			#blcu-v6 .v6-head { display:flex; align-items:center; justify-content:space-between; gap:.75rem }
			#blcu-v6 .v6-title { font-size:1.1rem; font-weight:600; line-height:1.45 }
			#blcu-v6 .v6-head .cbi-button, #blcu-v6 .v6-form .cbi-button { margin:0; float:none; width:auto; min-width:0; white-space:nowrap; flex:none }
			#blcu-v6 .v6-head .cbi-button { padding:.4rem .9rem; font-size:.88rem; height:auto; line-height:1.5 }
			#blcu-v6 .v6-note { font-size:.9rem; opacity:.82; overflow-wrap:anywhere }
			#blcu-v6 .v6-upstreams { border:1px solid var(--line); border-radius:.4rem; overflow:hidden }
			#blcu-v6 .v6-row { display:grid; grid-template-columns:1.15fr 2fr .9fr 1.2fr 1.6fr; align-items:center; gap:.8rem; padding:.75rem 1rem }
			#blcu-v6 .v6-row + .v6-row { border-top:1px solid var(--line) }
			#blcu-v6 .v6-row:first-child { font-size:.86rem; font-weight:600; background:var(--subtle); padding-block:.5rem }
			#blcu-v6 .v6-cell { min-width:0; overflow-wrap:anywhere; font-variant-numeric:tabular-nums }
			#blcu-v6 .v6-key { display:none }
			#blcu-v6 .v6-iface { font-weight:600; font-size:1rem }
			#blcu-v6 .v6-state { display:flex; align-items:center; gap:.4em; font-size:.85rem }
			#blcu-v6 .v6-state::before { content:""; background:#939baa; width:.55em; height:.55em; border-radius:50%; flex:none }
			#blcu-v6 .v6-ready::before { background:#22af7c }
			#blcu-v6 .v6-wait::before { background:#df9c2b }
			#blcu-v6 .v6-toggle { appearance:none; -webkit-appearance:none; display:inline-flex; align-items:center; justify-content:center; flex:none; gap:.55rem; min-height:2.4rem; width:auto; background:transparent; color:inherit; font:inherit; line-height:1.4; padding:0; margin:0; border:0; box-shadow:none; cursor:pointer }
			#blcu-v6 .v6-toggle:focus-visible { outline:2px solid #6275dd; outline-offset:3px }
			#blcu-v6 .v6-toggle:disabled { cursor:default; opacity:.65 }
			#blcu-v6 .v6-track { display:block; background:#929bad; border-radius:1rem; padding:3px; width:42px; height:24px }
			#blcu-v6 .v6-track::before { content:""; display:block; width:18px; height:18px; border-radius:50%; background:white; box-shadow:0 1px 3px #0003 }
			#blcu-v6 .v6-toggle[aria-checked=true] .v6-track { background:#576cde }
			#blcu-v6 .v6-toggle[aria-checked=true] .v6-track::before { transform:translateX(18px) }
			#blcu-v6 .v6-copy { display:grid; gap:.28rem }
			#blcu-v6 .v6-form { display:flex; flex-wrap:wrap; gap:1rem; align-items:end }
			#blcu-v6 .v6-field { display:grid; flex:1 1 13rem; min-width:0; gap:.35rem }
			#blcu-v6 .v6-field select { width:100%; min-width:0; max-width:100%; margin:0; text-overflow:ellipsis }
			@container (max-width: 48rem) {
				#blcu-v6 .v6-row:first-child { display:none }
				#blcu-v6 .v6-row { grid-template-columns:minmax(0,1fr); padding:.75rem; gap:.4rem }
				#blcu-v6 .v6-row:nth-child(2) { border-top:none }
				#blcu-v6 .v6-cell { display:grid; gap:.5rem; grid-template-columns:6em minmax(0,1fr) }
				#blcu-v6 .v6-cell:first-child { display:flex; justify-content:space-between; align-items:center; background:var(--subtle); padding:.55rem .75rem; margin:-.75rem -.75rem .2rem }
				#blcu-v6 .v6-empty .v6-cell:not(:first-child) { display:none }
				#blcu-v6 .v6-empty .v6-cell:first-child { background:transparent; padding:0; margin:0 }
				#blcu-v6 .v6-key { display:block; opacity:.8 }
			}

		`);
		const statusPanel = section.taboption('status', form.DummyValue, '_status', '');
		statusPanel.renderWidget = () => E('div', { class: 'blcu-panel' }, [
			layout, toolbar(overview, refresh), feedback, links, accountTitle, accountMessage, usage
		]);

		const names = availableNetworks.map(item => item.getName()).filter(name => name !== 'loopback');
		const existing = current.fallback_interface || current.interface;
		if (existing && !names.includes(existing))
			names.push(existing);
		const network = section.taboption('connections', form.ListValue, '_uplink', _('校园网接口'),
			_('选中「使用账号池」并保存应用后，原来使用的接口也可以加入账号池。'));
		for (const name of names)
			network.value(name);
		network.value('@pool', _('使用账号池'));
		network.rmempty = false;
		network.cfgvalue = sectionId => {
			if (map.data.get('blcu-portal', sectionId, 'uplink_mode') === 'pool')
				return '@pool';
			return map.data.get('blcu-portal', sectionId, 'interface') || existing || 'wan';
		};
		network.write = (sectionId, selected) => {
			const pooled = selected === '@pool';
			map.data.set('blcu-portal', sectionId, 'uplink_mode', pooled ? 'pool' : 'single');
			map.data.set('blcu-portal', sectionId, 'pool_enabled', pooled ? '1' : '0');
			if (!pooled)
				map.data.set('blcu-portal', sectionId, 'interface', selected);
		};

		const account = E('input', { type: 'text', class: 'cbi-input-text',
			'aria-label': _('校园网用户名'), autocomplete: 'username', maxlength: 60 });
		const password = E('input', { type: 'password', class: 'cbi-input-text',
			'aria-label': _('校园网密码'), autocomplete: 'new-password' });
		const save = action(this, _('保存主连接账号'), async () => {
			try {
				const response = await credentials(account.value.trim(), password.value);
				if (!response.ok)
					throw new Error(response.message);
				password.value = '';
				account.value = '';
				ui.addNotification(null, E('p', {}, [ response.message ]), 'info');
			} catch (error) {
				showError(error);
			}
		}, 'apply');

		panel(section, 'connections', '_credentials', '', E('h3', {}, _('主连接账号')),
			E('p', {}, _('账号单独保存，立即生效。接口和连接参数需在页底保存并应用。')),
			field(_('校园网用户名'), account), field(_('校园网密码'), password), toolbar(save));
		panel(section, 'connections', '_server', '', E('h3', {}, _('认证服务器')));
		const ip = section.taboption('connections', form.Value, 'server_ip', _('认证服务器 IP 地址'),
			_('支持 IPv4 和 IPv6。留空时使用系统 DNS。'));
		ip.datatype = 'ipaddr("nomask")';

		const addressMode = section.taboption('connections', form.ListValue, 'address_mode', _('连接模式'),
			_('双栈会在每条上联分别检查 IPv4 和 IPv6。两个地址族使用不同端口时，可在账号池中分别绑定。'));
		addressMode.value('auto', _('自动（沿用现有地址族选择）'));
		addressMode.value('ipv4', _('仅 IPv4'));
		addressMode.value('ipv6', _('仅 IPv6'));
		addressMode.value('dual', _('IPv4 和 IPv6 双栈'));
		addressMode.default = 'auto';
		addressMode.rmempty = false;

		const ipv6 = section.taboption('connections', form.Value, 'server_ipv6', _('IPv6 认证服务器'),
			_('可选。未填写时使用与 IPv6 匹配的认证地址或系统 DNS。'));
		ipv6.datatype = 'ip6addr("nomask")';
		ipv6.depends('address_mode', 'dual');
		ipv6.depends('address_mode', 'ipv6');

		const checkDuplicates = section.taboption('pool', form.Flag, 'check_duplicate_accounts',
			_('检测同一账号重复绑定'),
			_('关闭并保存应用后，同一账号可分别绑定 IPv4 和 IPv6 上联。每条上联需使用独立设备和 MAC。'));
		checkDuplicates.default = '1';
		checkDuplicates.rmempty = false;

		const poolTable = E('table', { class: 'table' });
		const poolFeedback = E('p', { role: 'status' });
		const interfaces = E('select', { class: 'cbi-input-select', 'aria-label': _('独立上联接口') }, [
			E('option', { value: '' }, _('选择独立上联')),
			...names.filter(name => name !== 'lan')
				.map(name => E('option', { value: name }, name))
		]);
		const poolUser = E('input', { type: 'text', class: 'cbi-input-text', 'aria-label': _('账号池用户名'),
			autocomplete: 'off', placeholder: _('校园网账号') });
		const poolPassword = E('input', { type: 'password', class: 'cbi-input-text', 'aria-label': _('账号池密码'),
			autocomplete: 'new-password', placeholder: _('新建账号时填写密码') });
		const poolServer = E('input', { type: 'text', class: 'cbi-input-text', autocomplete: 'off',
			'aria-label': _('认证服务器 IP 地址'), placeholder: _('留空沿用全局设置') });
		const poolNas = E('input', { type: 'text', class: 'cbi-input-text', autocomplete: 'off',
			'aria-label': _('接入网关 IP 地址'), placeholder: _('可选，登录跳转页的 nas-ip') });
		const poolEnabled = E('input', { type: 'checkbox' });
		poolEnabled.checked = true;

		let poolMode = !!current.exclusive;
		const reuseMain = E('input', { type: 'checkbox' });
		const reuseLabel = E('label', {}, [ reuseMain, ' ', _('沿用主连接账号') ]);
		const updateReuse = () => {
			reuseLabel.hidden = !poolMode || interfaces.value !== existing;
			if (reuseLabel.hidden)
				reuseMain.checked = false;
			poolUser.disabled = reuseMain.checked;
			poolPassword.disabled = reuseMain.checked;
		};
		interfaces.addEventListener('change', updateReuse);
		reuseMain.addEventListener('change', updateReuse);
		updateReuse();

		const resetPool = () => {
			interfaces.value = '';
			interfaces.disabled = false;
			poolUser.value = '';
			poolServer.value = '';
			poolNas.value = '';
			poolPassword.value = '';
			poolEnabled.checked = true;
			reuseMain.checked = false;
			updateReuse();
		};
		const closeEditor = () => {
			resetPool();
			ui.hideModal();
		};
		const openEditor = editing => {
			ui.showModal(editing ? _('编辑账号绑定') : _('添加账号绑定'), [
				E('div', { class: 'blcu-editor' }, [
					field(_('上联接口'), interfaces),
					field(_('认证服务器 IP 地址'), poolServer),
					E('p', {}, _('填写 IPv4 或 IPv6 地址后，此接口使用对应地址族认证。留空沿用全局地址和连接模式。')),
					field(_('接入网关 IP 地址'), poolNas),
					field(_('校园网账号'), poolUser),
					field(_('密码'), poolPassword), E('div', {}, reuseLabel),
					E('label', {}, [ poolEnabled, ' ', _('启用此绑定') ]),
					E('p', {}, editing ? _('密码留空可保留原密码。保存后立即生效。') : _('保存后立即生效。'))
				]),
				E('div', { class: 'right' }, [ action(this, _('取消'), closeEditor), ' ', savePool ])
			]);
			(editing ? poolUser : interfaces).focus();
		};
		const refreshPool = async (initial = null) => {
			try {
				const response = initial && Array.isArray(initial.entries) ? initial : await poolState();
				const list = response.entries || [];
				poolMode = response.exclusive;
				updateReuse();
				poolTable.replaceChildren(
					E('tr', { class: 'tr table-titles' }, [
						_('接口'), _('校园网账号'), _('认证服务器'), _('设备'), _('认证状态'), _('操作')
					].map(label => E('th', { class: 'th', scope: 'col' }, label))),
					...list.map(entry => {
						const state = entry.status || {};
						const exit = action(this, entry.paused ? _('恢复认证') : _('退出登录'), async () => {
							try {
								const response = await sessionAction(entry.paused, entry.interface);
								if (response) {
									ui.addNotification(null, E('p', {}, [ response.message ]), 'info');
									await refreshPool();
									await refreshStatus(true);
								}
							} catch (error) {
								showError(error);
							}
						});
						exit.disabled = !entry.paused && state.state !== 'online';
						const buttons = toolbar(exit,
							action(this, _('编辑'), () => {
								if (![...interfaces.options].some(option => option.value === entry.interface))
									interfaces.add(E('option', { value: entry.interface }, entry.interface));
								interfaces.value = entry.interface;
								interfaces.disabled = true;
								poolUser.value = entry.account;
								poolServer.value = entry.server_ip || '';
								poolNas.value = entry.nas_ip || '';
								poolPassword.value = '';
								poolEnabled.checked = entry.enabled;
								reuseMain.checked = false;
								updateReuse();
								openEditor(true);
							}),
							action(this, _('移除'), async () => {
								if (!window.confirm(_('移除此接口绑定的账号？')))
									return;
								const result = await poolRemove(entry.interface);
								if (!result.ok)
									throw new Error(result.message);
								resetPool();
								await refreshPool();
								await refreshStatus(true);
							}, 'remove')
						);
						return E('tr', { class: 'tr' }, [
							entry.interface, entry.account, entry.server_ip || _('沿用全局'), state.device || '—', entry.paused ? _('已暂停') : state.message || '—', buttons
						].map(value => E('td', { class: 'td' }, [ value ])));
					})
				);
				poolFeedback.textContent = !response.enabled
					? _('账号池未启用。请在「连接 → 校园网接口」选择「使用账号池」并保存应用。')
					: list.length ? '' : _('暂无额外上联账号');
			} catch (error) {
				poolFeedback.textContent = _('读取账号池失败');
			}
		};
		const savePool = action(this, _('保存账号绑定'), async () => {
			try {
				if (!interfaces.value)
					throw new Error(_('请选择独立上联接口'));
				const result = await poolSave(interfaces.value, reuseMain.checked ? ':main-credentials' : poolUser.value.trim(),
					poolPassword.value, poolEnabled.checked ? '1' : '0', poolServer.value.trim(), poolNas.value.trim());
				if (!result.ok)
					throw new Error(result.message);
				closeEditor();
				await refreshPool();
				await refreshStatus(true);
			} catch (error) {
				showError(error);
			}
		}, 'apply');
		panel(section, 'pool', '_pool', '',
			E('p', {}, _('在「网络 → 接口」创建独立上联，再为每条上联绑定账号。')),
			toolbar(action(this, _('添加绑定'), () => { resetPool(); openEditor(false); }, 'add'),
				action(this, _('刷新账号池'), refreshPool)), poolFeedback, scrollTable(poolTable));

		const note = text => E('div', { class: 'v6-note' }, [ text ]);
		const heading = (title, control) => E('div', { class: 'v6-head' }, [
			E('div', { class: 'v6-title', role: 'heading', 'aria-level': '3' }, title), control
		]);
		let refreshing = false;
		const natStatus = E('div', { class: 'v6-note', role: 'status' });
		const natWan = E('select', { class: 'cbi-input-select', 'aria-label': _('NAT66 上游') });
		const natId = 'blcu_nat66';
		const owner = 'blcu-portal';
		const natButton = action(this, _('暂存启用 NAT66'), async () => {
			try {
				const saved = uci.get(owner, 'nat66', 'upstream');
				const wan = saved || natWan.value;
				const rule = uci.get('firewall', natId);
				const source = uci.get('network', wan, 'sourcefilter');
				const ra = uci.get('dhcp', 'lan', 'ra_default');
				if (saved) {
					if (!rule || rule.name !== 'BLCU-NAT66' || source !== '0' || ra !== '1')
						throw new Error(_('配置已被其他服务修改，请先核对网络、RA 和防火墙设置。'));
					uci.remove('firewall', natId);
					uci.unset('network', wan, 'sourcefilter');
					uci.unset('dhcp', 'lan', 'ra_default');
					uci.remove(owner, 'nat66');
					uci.set(owner, 'main', 'force_v6', '0');
				} else {
					const link = (await ipv6State()).upstreams.find(x => x.interface === wan);
					const ula = uci.get('network', 'globals', 'ula_prefix');
					const zone = uci.sections('firewall', 'zone').find(z => z.name === 'wan');
					if (!link || !link.up || !link.default_route || !link.device ||
							!link.addresses.some(a => /^[23]/.test(a)) ||
							uci.get('network', wan, 'proto') !== 'dhcpv6' ||
							!zone || !([].concat(zone.network || []).join(' ').split(/\s+/)).includes(wan))
						throw new Error(_('请选择 wan 区域内已获得公网 IPv6 和默认路由的 DHCPv6 接口。'));
					if (!/^f[cd][0-9a-f:]+\/48$/i.test(ula || '') || !uci.get('network', 'lan', 'ip6assign') ||
							uci.get('dhcp', 'lan', 'ra') !== 'server')
						throw new Error(_('需要本地 ULA /48、LAN 前缀分配和 RA 服务器。'));
					if (rule || uci.get(owner, 'nat66') || source != null || ra != null)
						throw new Error(_('已有同名配置或自定义 sourcefilter、ra_default，已停止以免覆盖。'));
					uci.add('firewall', 'nat', natId);
					const options = { name: 'BLCU-NAT66', family: 'ipv6', src: 'wan',
						device: link.device, src_ip: ula, target: 'MASQUERADE' };
					for (const [key, value] of Object.entries(options))
						uci.set('firewall', natId, key, value);
					uci.set('network', wan, 'sourcefilter', '0');
					uci.set('dhcp', 'lan', 'ra_default', '1');
					uci.add(owner, 'nat66', 'nat66');
					uci.set(owner, 'nat66', 'upstream', wan);
				}
				await uci.save();
				await ui.changes.init();
				natButton.disabled = true;
				natStatus.textContent = _('已暂存，请核对变更并保存应用。');
			} catch (error) { showError(error); }
		}, 'apply');
		natButton.disabled = true;
		const cleanup = action(this, _('移除旧 OpenClash 覆写'), async () => {
			if (!window.confirm(_('移除旧版覆写并重启 OpenClash？'))) return;
			const result = await setPreference('0');
			if (!result.ok) return showError(new Error(result.message));
			cleanup.hidden = true;
			natStatus.textContent = result.message;
		});
		cleanup.hidden = true;
		const loadNat = async data => {
			cleanup.hidden = !data.preference?.enabled;
			try {
				await Promise.all(['network', 'dhcp', 'firewall', owner].map(c => uci.load(c)));
				const saved = uci.get(owner, 'nat66', 'upstream');
				const names = saved ? [saved] : data.upstreams.filter(x => x.up && x.default_route &&
					x.addresses.some(a => /^[23]/.test(a))).map(x => x.interface);
				natWan.replaceChildren(...names.map(name => E('option', { value: name }, name)));
				natWan.disabled = !!saved;
				natButton.textContent = saved ? _('暂存关闭 NAT66') : _('暂存启用 NAT66');
				natButton.disabled = !names.length;
				natStatus.textContent = saved ? _('已配置上游 ') + saved :
					names.length ? _('未启用') : _('暂无可用 IPv6 上游');
			} catch (error) { natStatus.textContent = _('无法读取网络或防火墙配置'); }
		};
		const upstreamInfo = E('div', { 'aria-live': 'polite' }, note(_('正在读取上游接口…')));
		const ipv6Feedback = E('div', { class: 'v6-note', role: 'status' });
		const prefixInput = E('select', { class: 'cbi-input-select', 'aria-label': _('委派前缀') });
		const lanInput = E('select', { class: 'cbi-input-select', 'aria-label': _('下发到 LAN') });
		const choices = {
			slaac: { label: _('SLAAC（RA 自动配置）'), dhcpv6: 'disabled',
				slaac: '1', stateful: '0', flags: ['none'] },
			stateless: { label: _('SLAAC + 无状态 DHCPv6'), dhcpv6: 'server',
				slaac: '1', stateful: '0', flags: ['other-config'] },
			stateful: { label: _('有状态 DHCPv6 + RA'), dhcpv6: 'server',
				slaac: '0', stateful: '1', flags: ['managed-config', 'other-config'] }
		};
		const methodInput = E('select', { class: 'cbi-input-select', 'aria-label': _('下发方式') },
			Object.entries(choices).map(([key, mode]) => E('option', { value: key }, mode.label)));

		const stageIPv6 = action(this, _('暂存 IPv6 下发配置'), async () => {
			try {
				const fresh = await ipv6State();
				const uplinks = fresh.upstreams || [];
				const chosen = uplinks.find(upstream => upstream.up && upstream.prefixes.some(prefix =>
					prefix.length <= 64 && prefixKey(upstream, prefix) === prefixInput.value));
				if (!chosen)
					throw new Error(_('委派前缀已变化，请刷新上游状态后重新选择。'));
				const prefix = chosen.prefixes.find(item =>
					prefixKey(chosen, item) === prefixInput.value);
				const lan = lanInput.value;
				const network = uci.sections('network', 'interface').find(item => item['.name'] === lan);
				const dhcp = uci.sections('dhcp', 'dhcp').find(item => (item.interface || item['.name']) === lan);
				if (!network || network.proto !== 'static' || !dhcp ||
						uplinks.some(item => item.interface === lan || (network.device && item.device === network.device)))
					throw new Error(_('请选择已有 DHCP 配置的下游静态 LAN 接口。'));
				const mode = choices[methodInput.value];
				if (!mode)
					throw new Error(_('请选择 IPv6 下发方式。'));
				const sectionId = dhcp['.name'];
				uci.set('network', lan, 'ip6assign', '64');
				uci.set('network', lan, 'ip6class', [...new Set([ 'local', prefix.class ])]);
				uci.set('dhcp', sectionId, 'ra', 'server');
				uci.set('dhcp', sectionId, 'dhcpv6', mode.dhcpv6);
				uci.set('dhcp', sectionId, 'ra_slaac', mode.slaac);
				uci.set('dhcp', sectionId, 'ra_flags', mode.flags);
				uci.set('dhcp', sectionId, 'dhcpv6_na', mode.stateful);
				uci.set('dhcp', sectionId, 'dhcpv6_pd', '0');
				uci.set('dhcp', sectionId, 'ndp', 'disabled');
				await uci.save();
				await ui.changes.init();
				ipv6Feedback.textContent = _('已暂存，请核对待应用配置后点击「保存并应用」。');
			} catch (error) {
				showError(error);
			}
		}, 'apply');
		stageIPv6.disabled = true;
		const lanField = (label, input) => E('div', { class: 'v6-field' }, [
			E('span', {}, label), input
		]);
		const lanForm = E('div', { class: 'v6-form', hidden: true }, [
			lanField(_('委派前缀'), prefixInput), lanField(_('下发接口'), lanInput),
			lanField(_('下发方式'), methodInput), stageIPv6
		]);
		const refreshIPv6 = async () => {
			if (refreshing)
				return;
			refreshing = true;
			refreshButton.disabled = natButton.disabled = stageIPv6.disabled = true;
			refreshButton.textContent = _('刷新中…');
			upstreamInfo.setAttribute('aria-busy', 'true');
			ipv6Feedback.textContent = '';
			try {
				const data = await ipv6State();
				const uplinks = data.upstreams || [];
				upstreamInfo.replaceChildren(uplinks.length ? upstreamTable(uplinks) :
					note(data.message || _('暂无校园网上游接口')));
				await loadNat(data);
				const before = prefixInput.value;
				const prefixes = uplinks.filter(upstream => upstream.up).flatMap(upstream => (upstream.prefixes || [])
					.filter(prefix => prefix.length <= 64)
					.map(prefix => E('option', { value: prefixKey(upstream, prefix) },
						upstream.interface + ' · ' + prefix.prefix)));
				prefixInput.replaceChildren(...prefixes);
				if (!prefixes.length) {
					lanForm.hidden = true;
					ipv6Feedback.textContent = data.message ? _('上游状态暂不可用。') :
						_('上游尚未分配可下发的 IPv6 前缀（DHCPv6-PD）。获得前缀后即可设置下发方式。');
					return;
				}
				if ([...prefixInput.options].some(item => item.value === before))
					prefixInput.value = before;
				try {
					await Promise.all([uci.load('network'), uci.load('dhcp')]);
					const currentLan = lanInput.value;
					const dhcpInterfaces = uci.sections('dhcp', 'dhcp').map(item => item.interface || item['.name']);
					const lan = uci.sections('network', 'interface')
						.filter(item => item.proto === 'static' && item['.name'] !== 'loopback' &&
							dhcpInterfaces.includes(item['.name']) &&
							!uplinks.some(upstream => upstream.interface === item['.name'] ||
								(item.device && item.device === upstream.device)));
					lanInput.replaceChildren(...lan.map(item => E('option', { value: item['.name'] }, item['.name'])));
					if ([...lanInput.options].some(item => item.value === currentLan))
						lanInput.value = currentLan;
					lanForm.hidden = stageIPv6.disabled = !lan.length;
					if (!lan.length)
						ipv6Feedback.textContent = _('未找到已有 DHCP 配置的下游 LAN 接口。');
				} catch (error) {
					lanForm.hidden = true;
					ipv6Feedback.textContent = _('当前会话不能编辑 LAN 和 DHCP 配置。');
				}
			} catch (error) {
				upstreamInfo.replaceChildren(note(_('上游状态读取失败，请刷新重试。')));
				natButton.disabled = true;
				lanForm.hidden = true;
				ipv6Feedback.textContent = _('上游状态暂不可用。');
			} finally {
				upstreamInfo.removeAttribute('aria-busy');
				refreshButton.textContent = _('刷新状态');
				refreshButton.disabled = refreshing = false;
			}
		};
		const refreshButton = action(this, _('刷新状态'), refreshIPv6);
		const ipv6Panel = E('div', { id: 'blcu-v6' }, [
			E('div', { class: 'v6-group' }, [ heading(_('上游 IPv6'), refreshButton), upstreamInfo ]),
			E('div', { class: 'v6-group' }, [
				heading(_('NAT66 共享上游 IPv6'), natButton),
				lanField(_('上游接口'), natWan), natStatus,
				note(_('适用于没有委派前缀的网络。LAN 设备共享上游地址，客户端自行选择 IPv4 或 IPv6。不会修改 DNS。')),
				cleanup
			]),
			E('div', { class: 'v6-group' }, [ heading(_('向 LAN 下发'), ''), lanForm, ipv6Feedback ])
		]);
		panel(section, 'ipv6', '_ipv6', '', ipv6Panel);

		const forceV6 = section.taboption('ipv6', form.Flag, 'force_v6', _('强制双栈域名使用 IPv6'),
			_('需先启用 NAT66。使用上游 IPv6 DNS 查询公网 AAAA，命中时不返回 A 记录。纯 IPv4 域名沿用原解析。IPv6 故障时双栈网站可能无法访问。切换会短暂重启 DNS。'));
		forceV6.default = '0';
		forceV6.rmempty = false;
		forceV6.validate = function(sid, value) {
			return value !== '1' || uci.get('blcu-portal', 'nat66', 'upstream') ?
				true : _('请先启用 NAT66 并保存应用。');
		};

		const logBody = E('tbody');
		const logFeedback = E('div', { role: 'status', class: 'log-message' }, _('正在读取认证日志…'));
		const logCount = E('strong');
		const logSize = E('select', { class: 'cbi-input-select', 'aria-label': _('每页条数') },
			[10, 20, 50].map(n => E('option', { value: String(n) }, _('每页 %d 条').format(n))));
		const logPage = E('select', { class: 'cbi-input-select', 'aria-label': _('跳转到页') });
		const events = {
			attempt: _('发起认证'), success: _('认证成功'), failed: _('认证失败'),
			unconfirmed: _('认证结果待确认'), state: _('状态变化'), check_failed: _('状态检测失败'),
			logout: _('退出登录'), logout_pending: _('退出待确认'), logout_failed: _('退出失败'),
			resume: _('恢复认证')
		};
		let entries = [], page = 1, loadingLogs = false, lastRead = 0;
		const previous = E('button', { type: 'button', class: 'cbi-button', click: () => renderLogs(page - 1) }, _('上一页'));
		const next = E('button', { type: 'button', class: 'cbi-button', click: () => renderLogs(page + 1) }, _('下一页'));
		const pager = E('div', { class: 'log-pager', hidden: true }, [ previous, logPage, next ]);
		const titles = [ _('时间'), _('接口'), _('地址族'), _('事件'), _('原因或结果') ];
		const logTable = E('table', { class: 'log-table', hidden: true }, [
			E('thead', {}, E('tr', {}, titles.map(title => E('th', { scope: 'col' }, title)))), logBody
		]);
		const renderLogs = requested => {
			const size = Number(logSize.value) || 10;
			const pages = Math.max(1, Math.ceil(entries.length / size));
			page = Math.max(1, Math.min(requested, pages));
			const start = (page - 1) * size;
			const visible = entries.slice(start, start + size);
			logCount.textContent = entries.length
				? _('第 %d–%d 条，共 %d 条').format(start + 1, start + visible.length, entries.length)
				: _('认证日志');
			logPage.replaceChildren(...Array.from({ length: pages }, (unused, i) =>
				E('option', { value: String(i + 1) }, _('%d / %d 页').format(i + 1, pages))));
			logPage.value = String(page);
			previous.disabled = page === 1;
			next.disabled = page === pages;
			pager.hidden = pages === 1;
			logTable.hidden = !visible.length;
			logBody.replaceChildren(...visible.map(entry =>
				E('tr', { 'data-event': entry.event }, [
					entry.time, entry.interface, entry.family ? 'IPv' + entry.family : '—',
					events[entry.event] || entry.event, entry.reason || '—'
				].map((value, i) => E('td', { 'data-label': titles[i] }, [ String(value || '—') ])))));
		};
		logSize.addEventListener('change', () => renderLogs(1));
		logPage.addEventListener('change', () => renderLogs(Number(logPage.value)));
		const refreshLogs = async (manual = false) => {
			if (loadingLogs || (!manual && Date.now() - lastRead < 5000))
				return;
			loadingLogs = true;
			refreshLogButton.disabled = true;
			logFeedback.textContent = _('正在读取认证日志…');
			try {
				const response = await readLogs();
				if (!Array.isArray(response.entries))
					throw new Error(_('日志格式无效'));
				entries = response.entries;
				renderLogs(manual ? 1 : page);
				lastRead = Date.now();
				logFeedback.textContent = entries.length ? '' : _('暂无认证日志');
			} catch (error) {
				logFeedback.textContent = entries.length
					? _('刷新失败，当前显示上次读取的记录。') : _('认证日志读取失败，请点击刷新日志重试。');
			} finally {
				refreshLogButton.disabled = loadingLogs = false;
			}
		};
		const refreshLogButton = action(this, _('刷新日志'), () => refreshLogs(true));
		const logPanel = E('div', { id: 'blcu-logs' }, [
			E('div', { class: 'log-top' }, [ logCount, logSize, refreshLogButton ]),
			logFeedback, logTable, pager
		]);
		panel(section, 'logs', '_logs', '', logPanel);

		const enabled = section.taboption('settings', form.Flag, 'enabled', _('自动检测并重连'),
			_('通过校园网 Portal 检测状态。连续确认离线后才重登，接口超时或状态未知时延后再查。'));
		enabled.rmempty = false;

		const interval = section.taboption('settings', form.Value, 'check_interval', _('检测间隔（秒）'));
		interval.datatype = 'range(15,3600)';
		interval.default = '60';
		interval.rmempty = false;
		interval.depends('enabled', '1');

		const threshold = section.taboption('settings', form.Value, 'offline_checks', _('触发重连的连续离线次数'));
		threshold.datatype = 'range(1,10)';
		threshold.default = '2';
		threshold.rmempty = false;
		threshold.depends('enabled', '1');

		panel(section, 'billing', '_billing', '', E('p', {}, _('根据本期已用流量估算超额费用。填写免费额度和单价后，在连接状态页查看估算结果。')));
		const decimalFields = [
			[ 'billing_free', _('月免费额度值'), _('没有免费额度时填写 0。') ],
			[ 'billing_price', _('超出免费额度单价'), _('按下方单位填写每 MiB 或每 GiB 的价格（元）。') ],
			[ 'billing_cap', _('封顶值（元）'), _('留空表示不封顶。填 0 表示超额用量免费。') ]
		];
		for (const [key, label, description] of decimalFields) {
			const option = section.taboption('billing', form.Value, key, label, description);
			option.validate = (_, value) => !value || nonnegativeDecimal(value) != null
				? true : _('请输入大于或等于 0 的十进制数。');
			if (key === 'billing_cap')
				continue;
			const unit = section.taboption('billing', form.ListValue, key + '_unit',
				key === 'billing_free' ? _('月免费额度单位') : _('超额单价计量单位'));
			unit.value('MiB', 'MiB');
			unit.value('GiB', 'GiB');
			unit.default = 'GiB';
		}

		panel(section, 'settings', '_updates', '', E('h3', {}, _('版本与更新')));
		const updateEnabled = section.taboption('settings', form.Flag, 'update_enabled', _('自动检查更新'));
		updateEnabled.default = '1';
		updateEnabled.rmempty = false;

		const updateHours = section.taboption('settings', form.Value, 'update_hours', _('更新检查间隔（小时）'));
		updateHours.datatype = 'range(1,168)';
		updateHours.default = '24';
		updateHours.depends('update_enabled', '1');

		const source = section.taboption('settings', form.Value, 'update_source', _('更新源链接'),
			_('可以填写 GitHub Releases 页面或兼容的 HTTPS 发布接口。留空时使用插件公开仓库。'));
		source.placeholder = 'https://github.com/DreamUniverse843/blcu-portal-openwrt/releases';
		source.validate = (_, value) => {
			if (!value)
				return true;
			try {
				const url = new URL(value);
				if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash)
					return true;
			} catch (error) {}
			return _('请输入不带身份信息和查询参数的 HTTPS 链接。');
		};

		const updateInfo = E('div', { role: 'status' });
		const renderUpdate = data => {
			updateInfo.replaceChildren(E('table', { class: 'table blcu-info' }, rows([
				[ _('已安装版本'), data.current ],
				[ _('最新版本'), data.latest ],
				[ _('最后检查时间'), data.checked_at ],
				[ _('检查结果'), data.message || _('尚未检查') ]
			])));
			if (data.link)
				updateInfo.append(E('p', {}, E('a', {
					href: data.link, target: '_blank', rel: 'noopener noreferrer'
				}, _('打开发布页面'))));
		};
		const check = action(this, _('立即检查更新'), async () => {
			try {
				renderUpdate(await checkUpdate());
			} catch (error) {
				showError(error);
			}
		});
		panel(section, 'settings', '_update', '', toolbar(check), updateInfo);

		poll.add(() => poolTable.getClientRects().length ? refreshPool() : null, 30);
		poll.add(() => links.getClientRects().length ? refreshStatus() : null, 30);
		return map.render().then(node => {
			refreshPool(current);
			const loadTab = (child, callback) => {
				const pane = child.closest('[data-tab]');
				if (!pane || pane.getAttribute('data-tab-active') === 'true')
					callback();
				if (pane)
					pane.addEventListener('cbi-tab-active', callback);
			};
			let initialPool = current.entries && links.closest('[data-tab]')?.getAttribute('data-tab-active') === 'true' ? current : null;
			loadTab(links, () => {
				const config = initialPool;
				initialPool = null;
				refreshStatus(true, config);
			});
			loadTab(ipv6Panel, refreshIPv6);
			// LuCI rebuilds the pane on save. Capture tab changes on the stable map.
			node.addEventListener('cbi-tab-active', event => {
				if (event.target.getAttribute('data-tab') === 'logs')
					refreshLogs();
			}, true);
			refreshLogs();
			loadTab(updateInfo, () => updateState().then(renderUpdate)
				.catch(() => renderUpdate({ message: _('无法读取更新状态') })));
			return node;
		});
	}
});
