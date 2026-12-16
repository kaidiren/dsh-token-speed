/**
 * dsh-token-speed — token 速度实时显示（浏览器半边）
 *
 * 在底部统计条里渲染 `N 轮 M 步 · xx tok/s`：
 *   - 轮/步来自 host 的 GET /dsh-tokspeed/api/stats?id=<sessionId>（host 侧读 sessionStats 投影）；
 *   - 速度来自同一条路由里的实时采样（host 半边挂在 llm/stream waterfall 上算的 3 秒滑动窗口）。
 *
 * 为什么不再"就地改写官方那格文本"：
 *   官方 activity 段读的是 `useProjection('sessionStats')`，而这条投影**没进**
 *   客户端可读投影的 schema（那份只有 tokenUsage / contextPressure / contextBreakdown 等，
 *   逐字段 z.object 且不 passthrough，未知键在下发时就被丢掉），浏览器永远拿不到，
 *   于是 `stats.steps` 恒为 0 → 官方那段 `if (stats.steps === 0) return null` 根本不渲染，
 *   没有节点可以改写。所以这里用 `priority: -1` 遮蔽官方那条，自己渲染。
 *
 *   ⚠️ 上游若把 sessionStats 补进客户端投影，删掉下面的 `priority: -1` 即可让位；
 *      或者直接卸载本插件恢复官方行为。
 *
 * 实现要点：
 *   1. list slot 每个 `id` 只渲染最低 priority 的 winner —— 同 id + priority:-1 就是遮蔽。
 *   2. fetch 失败时保留上一次的值，任何情况下都要渲染出内容（遮蔽之后这一段不能变空）。
 *   3. 所有异常就地吞掉：apply 抛错会让 GUI 弹「Failed to load plugins」并中断整个插件。
 */
window.__ModuleLoader__.load({
    id: 'dsh-token-speed',
    factory: function (require) {
        var module = { exports: {} };
        var exports = module.exports;

        var react = require('react');
        var h = react.createElement;

        var API_STATS = '/dsh-tokspeed/api/stats';
        /** 一次请求同时拿回轮/步与实时速度，所以轮询可以稍快。 */
        var POLL_MS = 400;
        var CSS_ID = 'dsh-token-speed/stats.css';

        if (
            typeof document !== 'undefined' &&
            document.querySelector('style[data-plugin-css="' + CSS_ID + '"]') === null
        ) {
            var styleTag = document.createElement('style');
            styleTag.dataset.plugin = 'dsh-token-speed';
            styleTag.dataset.pluginCss = CSS_ID;
            // 对齐官方 StatsPills 的视觉（同样的主题 token）：13px 一级、圆胶囊、数字等宽。
            styleTag.textContent = [
                '.tokspeed-anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}',
                '.tokspeed-pill{box-sizing:border-box;corner-shape:round;max-width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;border-radius:999px;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}',
                '.tokspeed-pill svg{flex:none;width:14px;height:14px}',
                '.tokspeed-label{text-overflow:ellipsis;min-width:0;overflow:hidden}',
                '.tokspeed-speed{display:inline-block;width:3ch;text-align:right;font-variant-numeric:tabular-nums}'
            ].join('');
            document.head.appendChild(styleTag);
        }

        /**
         * 速度数值：三位零填充定宽，范围钳制 000–999。
         * 空闲或读数无效时显示 000，超过上限显示 999，宽度恒定不随数值变化。
         */
        function speedDigits(tps) {
            var n = typeof tps === 'number' && isFinite(tps) ? Math.round(tps) : 0;
            if (n < 0) n = 0;
            if (n > 999) n = 999;
            var s = String(n);
            while (s.length < 3) s = '0' + s;
            return s;
        }

        /** 与官方 activity 段同款的仪表盘图标（自绘，避免依赖内部图标包）。 */
        function gaugeIcon() {
            return h(
                'svg',
                { viewBox: '0 0 16 16', 'aria-hidden': true },
                h('path', {
                    d: 'M3.2 12.2a5.8 5.8 0 1 1 9.6 0',
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-width': '1.5',
                    'stroke-linecap': 'round'
                }),
                h('path', {
                    d: 'M8 12.2 10.6 8',
                    fill: 'none',
                    stroke: 'currentColor',
                    'stroke-width': '1.5',
                    'stroke-linecap': 'round'
                })
            );
        }

        /** 提示过一次就够，别在每次轮询里刷控制台（每个会话各提示一次）。 */
        var warnedNoSessionFor = '';

        /** 会话级缓存：轮询恢复或组件重挂时先用上一次的值占位，避免闪空。 */
        function readCache(id) {
            try {
                var raw = sessionStorage.getItem('dsh-token-speed:' + id);
                return raw === null ? null : JSON.parse(raw);
            } catch (error) {
                return null;
            }
        }
        function writeCache(id, payload, tps) {
            try {
                sessionStorage.setItem('dsh-token-speed:' + id, JSON.stringify({ payload: payload, tps: tps }));
            } catch (error) {
                // 存储不可用时静默降级为纯内存状态
            }
        }

        /** 轮次/步数是否一致（仅显示用字段）。 */
        function statsEqual(a, b) {
            var an = a === null || a === undefined;
            var bn = b === null || b === undefined;
            if (an || bn) return an === bn;
            return a.turns === b.turns && a.steps === b.steps;
        }

        /** 会话 id 多来源兜底：注入值、会话对象、作用域属性依次取用。 */
        function sessionIdOf(props) {
            if (props === null || props === undefined) return undefined;
            if (typeof props.sessionId === 'string' && props.sessionId !== '') return props.sessionId;
            if (props.session !== null && props.session !== undefined && typeof props.session.id === 'string') return props.session.id;
            if (props.scope !== null && props.scope !== undefined && typeof props.scope.sessionId === 'string') return props.scope.sessionId;
            return undefined;
        }

        function StatsBar(props) {
            var sessionId = sessionIdOf(props);
            var cached = typeof sessionId === 'string' ? readCache(sessionId) : null;
            var pair = react.useState(cached === null ? null : cached.payload);
            var data = pair[0];
            var setData = pair[1];
            /** 最后一次有效速度：生成停下后继续显示它，不清空（沿用原插件「保留最后值」的约定）。 */
            var lastTps = react.useRef(cached !== null && typeof cached.tps === 'number' ? cached.tps : 0);

            react.useEffect(
                function () {
                    if (typeof sessionId !== 'string' || sessionId === '') {
                        if (warnedNoSessionFor !== 'missing') {
                            warnedNoSessionFor = 'missing';
                            console.warn('[dsh-token-speed] 未拿到 sessionId，统计条暂时无数据');
                        }
                        return undefined;
                    }
                    var alive = true;
                    var inFlight = false;
                    var pull = function () {
                        // 在途保护：host 读取慢时不叠加并发轮询；页面隐藏时停轮询，超时后放弃本次请求。
                        if (inFlight) return;
                        if (typeof document !== 'undefined' && document.hidden) return;
                        inFlight = true;
                        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                        var abortTimer = controller === null ? null : setTimeout(function () { controller.abort(); }, 5000);
                        fetch(API_STATS + '?id=' + encodeURIComponent(sessionId), {
                            cache: 'no-store',
                            credentials: 'same-origin',
                            signal: controller === null ? undefined : controller.signal
                        })
                            .then(function (res) {
                                return res.ok ? res.json() : null;
                            })
                            .then(function (payload) {
                                if (!alive || payload === null || payload.ok !== true) return;
                                // 只记住有效的实时值；空闲时 host 报 0，这里保留上一次的读数。
                                if (typeof payload.tps === 'number' && isFinite(payload.tps) && payload.tps > 0) {
                                    lastTps.current = payload.tps;
                                }
                                // 失败/空响应保留上一次的值；统计偶发缺失时保留上一次计数，避免数字跳空。
                                // 读数与上次一致时返回同一对象，React 跳过重渲染，避免空转轮询持续搅动界面。
                                setData(function (prev) {
                                    var effectiveStats = (payload.stats === null || payload.stats === undefined) && prev !== null && prev !== undefined ? prev.stats : payload.stats;
                                    if (prev !== null && prev !== undefined && prev.tps === payload.tps && statsEqual(prev.stats, effectiveStats)) return prev;
                                    if (effectiveStats !== payload.stats) return { ok: true, tps: payload.tps, stats: effectiveStats };
                                    return payload;
                                });
                                writeCache(sessionId, payload, lastTps.current);
                            })
                            .catch(function () {
                                // 网络抖动忽略，保留上一次的值
                            })
                            .then(function () {
                                if (abortTimer !== null) clearTimeout(abortTimer);
                                inFlight = false;
                            });
                    };
                    var onVisibility = function () {
                        if (!document.hidden) pull();
                    };
                    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                        document.addEventListener('visibilitychange', onVisibility);
                    }
                    pull();
                    var timer = setInterval(pull, POLL_MS);
                    return function () {
                        alive = false;
                        clearInterval(timer);
                        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                            document.removeEventListener('visibilitychange', onVisibility);
                        }
                    };
                },
                [sessionId]
            );

            var stats = data === null || data === undefined ? null : data.stats;
            var counts =
                stats === null || stats === undefined || typeof stats.turns !== 'number' || typeof stats.steps !== 'number'
                    ? null
                    : stats.turns + ' 轮 ' + stats.steps + ' 步';
            // 速度段恒显示：读数大于 0 时用最新读数，读数为 0（生成间隙）时沿用上一次正值，
            // 避免在 000 与正值之间来回切换；从未有过正值时沿用对象初值 0，显示 000。
            var currentTps =
                data !== null && data !== undefined && typeof data.tps === 'number' && isFinite(data.tps) && data.tps > 0
                    ? data.tps
                    : lastTps.current;
            var digits = speedDigits(currentTps);

            return h(
                'span',
                {
                    className: 'tokspeed-anchor',
                    'data-composer-stat': 'activity',
                    'data-dsh-tokspeed': 'stats'
                },
                h(
                    'span',
                    { className: 'tokspeed-pill' },
                    gaugeIcon(),
                    h(
                        'span',
                        { className: 'tokspeed-label' },
                        counts === null ? '' : counts + ' · ',
                        h('span', { className: 'tokspeed-speed' }, digits),
                        ' tok/s'
                    )
                )
            );
        }

        function apply(ctx) {
            try {
                if (ctx === null || ctx === undefined || ctx.slots === undefined) {
                    console.warn('[dsh-token-speed] 没有 slots 服务，统计条未注册');
                    return;
                }
                ctx.slots.inject('conversation.composer.dock', function () {
                    return ctx.slots.register(
                        {
                            name: 'conversation.composer.dock',
                            id: 'activity', // 与官方同 id
                            order: 0,
                            priority: -1, // 遮蔽官方那条（它因投影取不到值而恒不渲染）
                            inject: function (sessionId) {
                                var id = typeof sessionId === 'string'
                                    ? sessionId
                                    : sessionId !== null && sessionId !== undefined && typeof sessionId.key === 'string'
                                        ? sessionId.key
                                        : sessionId !== null && sessionId !== undefined && typeof sessionId.sessionId === 'string'
                                          ? sessionId.sessionId
                                          : undefined;
                                return { sessionId: id };
                            }
                        },
                        StatsBar
                    );
                });
                console.info('[dsh-token-speed] 统计条已注册（遮蔽官方 activity 段）');
            } catch (error) {
                console.warn('[dsh-token-speed] 统计条注册失败（已忽略）：', error);
            }
        }

        /** 控制台自检入口。 */
        window.__dshTokenSpeed = {
            version: 2,
            api: API_STATS,
            ping: function (sessionId) {
                return fetch(API_STATS + '?id=' + encodeURIComponent(sessionId), {
                    cache: 'no-store',
                    credentials: 'same-origin'
                }).then(function (res) {
                    return res.json();
                });
            }
        };

        exports.apply = apply;
        exports.inject = ['slots'];
        return module.exports;
    }
});
