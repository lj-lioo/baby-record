import { openAgents } from './agents.js';
import { openCloudAgenda, cloudOutboxBadgeCount } from './cloud-agenda.js';
import { isCloudAgendaEnabled } from '../cloud-agenda-client.js';
import { pendingRevokes, refreshAgents } from '../agent-owner.js';
// 设置：推送提醒、快捷指令名称、数据备份（导出/导入 JSON）
import { store, uid } from '../store.js';
import { esc, toast, trySave, confirmSheet, openSheet, closeSheet } from '../ui.js';
import { pushStatus, enablePush, disablePush, sendTestPush, isIOS, isStandalone, apiBase } from '../push.js';
import { showAlarm } from './alarm.js';
import { openHelpSheet } from './help.js';
import { unlockAudio } from '../sound.js';
import { todayStr, cnDate } from '../dates.js';
import { createShortcutName, testAlarmUrl } from '../shortcuts.js';
import { alarmCallbackStatus, startAlarmCallback } from '../alarm-callback.js';
import { openVaxPlan, openCheckupPlan, planCounts } from './vaxplan.js';
import { openPaidCatalog, catalogCounts } from './paidcat.js';
import { syncAvailable, syncStatus, enableSync, disableSync, syncNow, pauseSync } from '../sync.js';
import { extractSyncKey } from '../sync-core.js';
import { pingPhotoServer, videoCacheInfo, clearVideoCache } from '../photos.js';
import {
  getRole, selectLocalRole, canEditDangerousSettings, canEditProfile, requireDangerousSettings, requireAlarm,
  ROLE_RESELECT_HINT, ADMIN_ROLES, ELDER_ROLES, roleCapabilityText, openRolePicker, copyInviteFor,
} from '../roles.js';
// 本组 JS 文件的版本（每次发布与 config.js 的 appVersion、sw.js 的 VERSION 一起改）；两者不一致说明 JS 还是旧缓存
export const APP_BUILD = '1.21.0';

const HELP_ENTRY = `<button class="card settings-help-entry" type="button" id="openSettingsHelp" aria-haspopup="dialog">
  <span class="settings-help-icon" aria-hidden="true">📖</span>
  <span>使用帮助</span>
  <span class="settings-help-arrow" aria-hidden="true"></span>
</button>`;

/** 编辑宝宝资料；保存后触发 rerender */
export function openBabyProfile({ onSaved } = {}) {
  if (!canEditProfile()) { toast('当前身份不能修改宝宝资料'); return; }
  const st = store.state.settings;
  openSheet(`
    <h3>宝宝资料</h3>
    <p class="small muted" style="margin-top:0">宝宝资料会加密同步给全家。出生当天算第 1 天。</p>
    <div class="field"><label for="bp-name">宝宝名字 / 小名</label>
      <input id="bp-name" class="input" maxlength="20" placeholder="例如：豆豆" value="${esc(st.babyName || '')}"></div>
    <div class="field"><label for="bp-bday">出生日期</label>
      <input id="bp-bday" type="date" class="input" value="${esc(st.babyBirthday || '')}" max="${todayStr()}"></div>
    <div class="field"><label for="bp-time">出生时间（可选）</label>
      <input id="bp-time" type="time" class="input" value="${esc(st.babyBirthTime || '')}"></div>
    <div class="field"><label for="bp-sex">性别（可选，用于生长参考）</label>
      <select id="bp-sex" class="input">
        <option value="">未设置</option>
        <option value="male"${st.babySex === 'male' ? ' selected' : ''}>男宝</option>
        <option value="female"${st.babySex === 'female' ? ' selected' : ''}>女宝</option>
      </select></div>
    <div class="btn-row"><button class="btn ghost" data-a="cancel">取消</button><button class="btn" data-a="save">保存</button></div>
  `, (sheet) => {
    sheet.querySelector('[data-a=cancel]').onclick = () => closeSheet();
    sheet.querySelector('[data-a=save]').onclick = () => {
      if (!canEditProfile()) { toast('当前身份不能修改宝宝资料'); return; }
      const name = sheet.querySelector('#bp-name').value.trim().slice(0, 20);
      const bday = sheet.querySelector('#bp-bday').value;
      const time = sheet.querySelector('#bp-time').value;
      const sex = sheet.querySelector('#bp-sex').value;
      if (bday && !/^\d{4}-\d{2}-\d{2}$/.test(bday)) { toast('请选择正确的出生日期'); return; }
      if (bday && bday > todayStr()) { toast('出生日期不能是未来'); return; }
      if (time && !bday) { toast('请先填写出生日期'); return; }
      if (!trySave(() => store.updateSettings({ babyName: name, babyBirthday: bday || '', babyBirthTime: time, babySex: sex }))) return;
      closeSheet();
      toast(name ? `已保存「${name}」` : '已保存宝宝资料');
      window.dispatchEvent(new CustomEvent('rerender'));
      if (onSaved) onSaved();
    };
    setTimeout(() => sheet.querySelector('#bp-name')?.focus(), 50);
  });
}

function agentsEntryText(showCloud, count) {
  const label = showCloud ? 'AI 日程管理（旧·手机中转）' : 'AI 日程管理';
  return `${label}${count ? `（${count} 项远端撤权待完成）` : ''}　›`;
}

function cloudAgendaEntryText() {
  const b = cloudOutboxBadgeCount();
  const parts = [];
  if (b.pending) parts.push(`${b.pending} 待同步`);
  if (b.conflicts) parts.push(`${b.conflicts} 冲突`);
  if (b.failed) parts.push(`${b.failed} 失败`);
  return `☁️ 云端普通日程（方案 C）${parts.length ? `（${parts.join(' / ')}）` : ''}　›`;
}

export function renderSettings(root) {
  const st = store.state.settings;
  const saveSettings = patch => requireDangerousSettings() && trySave(() => store.updateSettings(patch));
  const changeSound = e => {
    if (!trySave(() => store.updateSettings({ sound: e.target.checked }))) e.target.checked = store.state.settings.sound;
  };
  const admin = canEditDangerousSettings();
  const role = getRole();

  const familyCard = `
    <section class="card" id="familyCard">
      <h2>👨‍👩‍👧 亲友团</h2>
      <p class="small muted" style="margin-top:0">本机身份决定能改什么；全家数据仍靠同步密钥（密钥请口头/私聊告知，邀请链接里不会带密钥）。</p>
      <div class="kv"><span>当前身份</span><span id="familyRoleLab"><b>${role ? esc(role) : '未选择'}</b>${role && ADMIN_ROLES.includes(role) ? ' · 管理员' : role && ELDER_ROLES.includes(role) ? ' · 亲友' : ''}</span></div>
      ${role || admin ? `<p class="small" style="margin:8px 0">${esc(roleCapabilityText(role))}</p>` : ''}
      ${admin ? `
      <div class="field"><label for="familyRole">切换本机身份</label>
        <select id="familyRole" class="input">${ADMIN_ROLES.map((r) => `<option value="${esc(r)}" ${r === role ? 'selected' : ''}>${esc(r)}</option>`).join('')}${!role ? '<option value="" selected disabled>请选择</option>' : ''}</select></div>
      <p class="small muted" style="margin-top:0">生成邀请链接发给对方，对方打开后写入对应身份（链接约 7 天有效，不含同步密钥）：</p>
      <div class="btn-row" style="flex-wrap:wrap;gap:8px" id="inviteBtns">
        ${ADMIN_ROLES.map((r) => `<button type="button" class="btn secondary" data-inv="${esc(r)}" style="padding:8px 10px;font-size:14px">邀请${esc(r)}</button>`).join('')}
      </div>` : `
      <p class="note small">${ROLE_RESELECT_HINT}</p>
      <button class="btn secondary block" id="btnPickRole" style="margin-top:8px">查看切换方式</button>`}
    </section>`;

  if (!admin) {
    // 老人：只看身份说明 + 少量无害项
    const showCloud = isCloudAgendaEnabled();
    root.innerHTML = `
      <header class="topbar"><h1>设置</h1></header>
    ${window.babyTheme?.controls() || ''}
      ${familyCard}
      ${showCloud ? `<button class="card settings-help-entry" id="cloudAgendaEntry" type="button">${esc(cloudAgendaEntryText())}</button>` : ''}
      <section class="card">
        <h2>🔧 其他</h2>
        <div class="kv"><span>提醒页铃声</span><label><input type="checkbox" id="soundOn" ${st.sound ? 'checked' : ''}> 开启</label></div>
        <p class="small muted" style="text-align:center" id="appVer">宝宝记录 v${esc(APP_BUILD)}${(window.BABY_CONFIG?.appVersion || APP_BUILD) !== APP_BUILD ? ` · 正在更新到 v${esc(window.BABY_CONFIG.appVersion)}，请关闭后重新打开` : ''}</p>
      </section>
      ${HELP_ENTRY}`;
    const q = (s) => root.querySelector(s);
    q('#openSettingsHelp').onclick = () => openHelpSheet(null, q('#openSettingsHelp'));
    q('#cloudAgendaEntry')?.addEventListener('click', () => openCloudAgenda());
    q('#soundOn').onchange = changeSound;
    q('#btnPickRole') && (q('#btnPickRole').onclick = () => openRolePicker({ force: true, onDone: () => renderSettings(root) }));
    return;
  }

  const pendingAgentRevokes = pendingRevokes().length;
  const showCloud = isCloudAgendaEnabled();

  root.innerHTML = `
    <header class="topbar"><h1>设置</h1></header>
    ${window.babyTheme?.controls() || ''}

    ${familyCard}

    <button class="card settings-help-entry" id="agents" type="button">${esc(agentsEntryText(showCloud, pendingAgentRevokes))}</button>
    ${pendingAgentRevokes ? `<p class="note small" role="alert" id="agentsPendingHint">${esc(agentsPendingText(pendingAgentRevokes))}</p>` : ''}
    ${showCloud ? `<button class="card settings-help-entry" id="cloudAgendaEntry" type="button">${esc(cloudAgendaEntryText())}</button>` : ''}
    <section class="card" id="babyProfileCard">
      <h2>👶 宝宝资料</h2>
      <p class="small muted" style="margin-top:0">左上角显示的名字和「已出生第几天」；修改后全家云同步可见。</p>
      <div class="kv"><span>名字 / 小名</span><span>${st.babyName ? esc(st.babyName) : '<span class="muted">未设置（显示「宝宝记录」）</span>'}</span></div>
      <div class="kv"><span>出生日期</span><span>${st.babyBirthday ? esc(cnDate(st.babyBirthday, true)) : '<span class="muted">未设置</span>'}</span></div>
      <div class="kv"><span>出生时间</span><span>${st.babyBirthTime ? esc(st.babyBirthTime) : '<span class="muted">未设置</span>'}</span></div>
      <div class="kv"><span>性别</span><span>${st.babySex === 'male' ? '男宝' : st.babySex === 'female' ? '女宝' : '<span class="muted">未设置</span>'}</span></div>
      <button class="btn block" id="btnBabyProfile" style="margin-top:10px">编辑宝宝资料</button>
    </section>

    <section class="card">
      <h2>⏰ iPhone 闹钟提醒（推荐）</h2>
      <p class="small muted" style="margin-top:0">通过「快捷指令」在「提醒事项」的「宝宝」列表中创建<b>紧急</b>提醒：到点全屏响铃，静音也会响。需要 iOS 26.2+，并按 <a href="#/help?section=h-shortcut" data-settings-help="h-shortcut">帮助页</a> 创建一次快捷指令。</p>
      <div class="field"><label for="scName">快捷指令基础名称</label>
        <input id="scName" class="input" value="${esc(st.shortcutName)}"></div>
      <button class="btn block" id="btnTestAlarm">测试闹钟（2分钟后响）</button>
      <p class="small muted">会在「宝宝」列表新建一条「【宝宝】测试闹钟」紧急提醒，2 分钟后响铃。测试后可在「提醒事项」里删除它。</p>
      <p class="small muted">实际调用「<b>${esc(createShortcutName())}</b>」。首次请按<a href="#/help?section=h-shortcut" data-settings-help="h-shortcut">帮助</a>配置仅创建的副本。改时间时，App 会显示旧时间和新时间供你在「提醒事项」里核对。</p>
      <button class="btn secondary block" id="btnTestAlarmCallback">测试闹钟回传</button>
      <p class="small muted" role="status" id="alarmCallbackStatus">${esc(alarmCallbackStatus(createShortcutName()))}</p>
      <button class="btn secondary block" id="btnPreview">预览App内全屏提醒页（含铃声）</button>
    </section>

    <section class="card" id="vaxCard">
      <h2>📋 一键生成日程</h2>
      <p class="small muted" style="margin-top:0">输入宝宝生日，按国家规范自动添加到 6 周岁的免费疫苗（国家免疫规划 2026年版）和儿保体检（0～6岁儿童健康管理）日程；重复生成不会重复添加。自费疫苗默认「待定」，在「💰 自费疫苗（待定）」里按需加入计划。</p>
      <div class="kv"><span>宝宝生日</span><span>${st.babyBirthday ? esc(cnDate(st.babyBirthday, true)) : '<span class="muted">未设置</span>'}</span></div>
      <div class="kv"><span>💉 已生成的疫苗事项</span><span>${planCounts('vaccine')} 个</span></div>
      <div class="kv"><span>💰 已加入计划的自费疫苗</span><span>${(() => { const c = catalogCounts(); return `${c.planned} 种（${c.doses} 剂未完成）`; })()}</span></div>
      <div class="kv"><span>🩺 已生成的体检事项</span><span>${planCounts('checkup')} 个</span></div>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn" id="btnVax" style="background:var(--vaccine)">💉 疫苗计划</button>
        <button class="btn" id="btnChk" style="background:var(--checkup)">🩺 体检计划</button>
      </div>
      <button class="btn block" id="btnPaid" style="background:var(--paidvax);margin-top:10px">💰 自费疫苗（待定）</button>
    </section>

    <section class="card">
      <h2>🔔 网页推送通知（可选·备用）</h2>
      <p class="small muted" style="margin-top:0">到了提醒时间，iPhone 弹出普通通知「宝宝提醒：今天 10:00 打疫苗」，点开是全屏提醒页。推送服务目前为临时服务，可能中断，请以闹钟提醒为主。<br>
      <b>需要：</b>iOS 16.4 及以上 · 先把本App<b>添加到主屏幕</b>并<b>从主屏幕图标打开</b> · 允许通知。</p>
      <ul class="list" id="pushStatus"><li class="kv"><span>检测中…</span></li></ul>
      <div style="display:flex;flex-direction:column;gap:10px;margin-top:12px">
        <button class="btn secondary block" id="btnEnable">开启推送提醒</button>
        <div class="btn-row">
          <button class="btn secondary" id="btnTest">立即测试通知</button>
          <button class="btn secondary" id="btnTest60">1分钟后测试</button>
        </div>
        <button class="btn ghost block" id="btnDisable">关闭推送</button>
      </div>
      <p class="note small">「1分钟后测试」：点完后回到主屏幕或锁屏，1分钟内应收到通知。若收不到，请检查 iPhone「设置 → 通知 → 宝宝记录」是否允许通知，以及专注模式是否屏蔽了通知。</p>
    </section>

    ${syncAvailable() ? syncCardHtml() : ''}

    <section class="card" id="photoCard">
      <h2>📷 照片服务（极空间）</h2>
      <p class="small muted" style="margin-top:0">相册原图/视频以普通照片文件存到你家极空间（按 年/年-月 分文件夹，极空间相册可直接看）；说明和图片引用走云同步；缩略图保存在本机、通过照片服务共享。<b>注意：</b>App 本身在 HTTPS（GitHub Pages）上，浏览器禁止它去连局域网的 <span class="kbd">http://192.168.x.x</span>（Safari 地址栏直接打开可以，App 里会 Load failed）。照片服务地址必须是 <b>https://…</b>（买域名后用 Cloudflare Tunnel 指到极空间 8789）。</p>
      <div class="field"><label for="photoApi">照片服务地址</label>
        <input id="photoApi" class="input" placeholder="https://photo.jiayouzhaozhao.cn" value="${esc(st.photoApi || window.BABY_CONFIG?.photoApi || '')}"></div>
      <div class="btn-row"><button class="btn secondary" id="btnPhotoTest">测试连接</button><button class="btn ghost" id="btnPhotoSave">保存</button></div>
      <div class="field"><label for="photoToken">照片服务令牌（NAS 未设 PHOTO_TOKEN 时留空）</label><input id="photoToken" class="input" type="password" autocomplete="off" value="${esc(st.photoToken || '')}"></div>
      <p class="small muted" id="photoTestResult" style="margin-top:8px"></p>
      <div id="migrateBox" style="margin-top:8px"></div>
      <h3 style="margin:14px 0 6px;font-size:15px">🎬 视频（省流量）</h3>
      <div class="field"><label for="videoMaxMB">视频大小上限（MB）</label>
        <input id="videoMaxMB" class="input" type="number" inputmode="numeric" min="10" max="2000" value="${esc(String(st.videoMaxMB || 200))}"></div>
      <div class="field"><label for="videoCacheMB">本机视频缓存上限（MB）</label>
        <input id="videoCacheMB" class="input" type="number" inputmode="numeric" min="50" max="5000" value="${esc(String(st.videoCacheMB || 500))}"></div>
      <div class="btn-row"><button class="btn ghost" id="btnVideoCacheClear">清空本机视频缓存</button></div>
      <p class="small muted" id="videoCacheInfo" style="margin-top:6px">本机视频缓存：计算中…</p>
      <p class="note small">视频点开后静音自动播放，可拖动进度和横屏观看；明文视频边下边播，旧加密视频仍需先解密。超过大小上限会拒绝，请在 iPhone 相册里剪短后再传。</p>
      <p class="note small">部署说明见仓库 <code>sync/photo-server/README.md</code>（极空间 Docker 挂载文件夹、端口 8789）。未填地址时仍可本机选图预览，元数据可先同步，全家看原图需填地址。</p>
    </section>

    <section class="card">
      <h2>💾 数据备份</h2>
      <p class="small muted" style="margin-top:0">${syncStatus().enabled ? '已开启云同步：数据保存在本机，并加密同步到云端。' : '数据只保存在这台手机的本App里（无需登录）。'}建议定期导出备份，换手机或清理Safari数据前一定要导出。</p>
      <div class="btn-row"><button class="btn secondary" id="btnExport">导出备份</button><button class="btn secondary" id="btnImport">导入备份</button></div>
      <input type="file" id="fileImport" accept="application/json,.json,text/plain" hidden>
      <p class="small muted">当前共有 <b>${store.displayEvents().length}</b> 个事项 · <b>${store.photos().length}</b> 张照片。</p>
    </section>

    <section class="card">
      <h2>🔧 其他</h2>
      <div class="kv"><span>提醒页铃声</span><label><input type="checkbox" id="soundOn" ${st.sound ? 'checked' : ''}> 开启</label></div>
      <details><summary class="small">高级：推送服务地址</summary>
        <div class="field" style="margin-top:8px"><input id="pushApi" class="input" placeholder="留空使用默认" value="${esc(st.pushApi)}">
        <div class="small muted">当前使用：${esc(apiBase() || '未配置')}</div></div>
      </details>
      <button class="btn danger block" id="btnReset" style="margin-top:12px">清空本机并断开同步</button>
      <p class="small muted" style="text-align:center" id="appVer">宝宝记录 v${esc(APP_BUILD)}${(window.BABY_CONFIG?.appVersion || APP_BUILD) !== APP_BUILD ? ` · 正在更新到 v${esc(window.BABY_CONFIG.appVersion)}，请关闭后重新打开` : ''}</p>
    </section>
    ${HELP_ENTRY}`;

  const q = (s) => root.querySelector(s);
  q('#openSettingsHelp').onclick = () => openHelpSheet(null, q('#openSettingsHelp'));
  q('#agents').onclick=()=>openAgents();
  q('#cloudAgendaEntry')?.addEventListener('click', () => openCloudAgenda());
  if (pendingAgentRevokes && syncStatus().enabled) refreshAgents()?.catch(() => {});
  refreshStatus(q('#pushStatus'));

  const fr = q('#familyRole');
  if (fr) fr.onchange = () => {
    const r = fr.value;
    if (!r) return;
    if (!requireDangerousSettings() || !selectLocalRole(r)) { fr.value = getRole(); return; }
    toast(`本机身份已设为「${r}」`);
    renderSettings(root);
    window.dispatchEvent(new CustomEvent('rerender'));
  };
  root.querySelectorAll('[data-inv]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try { await copyInviteFor(b.dataset.inv); } catch (e) { toast(e.message, 4000); }
      b.disabled = false;
    };
  });

  q('#btnEnable').onclick = async () => {
    if (!requireDangerousSettings()) return;
    unlockAudio();
    const btn = q('#btnEnable');
    btn.disabled = true;
    try { await enablePush(); toast('推送提醒已开启 🎉'); } catch (e) { toast(e.message, 4500); }
    btn.disabled = false;
    refreshStatus(q('#pushStatus'));
  };
  q('#btnTest').onclick = async () => {
    if (!requireDangerousSettings()) return;
    try { await sendTestPush(0); toast('已发送测试通知，请留意通知栏'); } catch (e) { toast('发送失败：' + e.message, 4000); }
  };
  q('#btnTest60').onclick = async () => {
    if (!requireDangerousSettings()) return;
    try { await sendTestPush(60); toast('1分钟后会收到测试通知，现在可以回到主屏幕或锁屏'); } catch (e) { toast('设置失败：' + e.message, 4000); }
  };
  q('#btnBabyProfile').onclick = () => openBabyProfile({ onSaved: () => renderSettings(root) });
  q('#btnVax').onclick = () => openVaxPlan();
  q('#btnChk').onclick = () => openCheckupPlan();
  q('#btnPaid').onclick = () => openPaidCatalog();
  q('#btnTestAlarm').onclick = () => { if (requireAlarm()) location.href = testAlarmUrl(); };
  q('#btnTestAlarmCallback').onclick = () => {
    if (!requireAlarm()) return;
    const callback = startAlarmCallback({ name: createShortcutName() });
    if (!callback) { toast('无法开始测试，请重开 App 后再试'); return; }
    q('#alarmCallbackStatus').textContent = '等待测试回执';
    location.href = testAlarmUrl(callback.url);
  };
  q('#btnPreview').onclick = () => {
    unlockAudio();
    const now = new Date(); now.setHours(now.getHours() + 2, 0, 0, 0);
    const demo = { id: 'demo', date: todayStr(), time: `${String(now.getHours()).padStart(2, '0')}:00`, title: '打疫苗（示例）', category: 'vaccine', note: '带上疫苗本和医保卡', reminders: [] };
    if (now.getDate() !== new Date().getDate()) demo.time = '23:30';
    showAlarm({ rid: `demo-${uid()}`, eventId: 'demo', ev: demo, fireAt: Date.now(), label: '提前2小时提醒' });
  };
  q('#btnDisable').onclick = async () => {
    if (!requireDangerousSettings()) return;
    try { await disablePush(); toast('已关闭推送'); refreshStatus(q('#pushStatus')); }
    catch (e) { toast(e.roleDenied ? e.message : '未能关闭推送，请重试'); }
  };
  root.querySelectorAll('[data-settings-help]').forEach((link) => {
    link.onclick = (event) => {
      event.preventDefault();
      openHelpSheet(link.dataset.settingsHelp, link);
    };
  });
  q('#scName').onchange = (e) => {
    if (saveSettings({ shortcutName: e.target.value.trim() || '宝宝闹钟' })) toast('已保存');
    else e.target.value = store.state.settings.shortcutName;
  };
  q('#soundOn').onchange = changeSound;
  q('#pushApi').onchange = (e) => {
    if (!saveSettings({ pushApi: e.target.value.trim() })) { e.target.value = store.state.settings.pushApi; return; }
    toast('已保存'); refreshStatus(q('#pushStatus'));
  };

  if (syncAvailable()) bindSyncCard(root);

  q('#btnPhotoSave').onclick = () => {
    if (!saveSettings({ photoToken: q('#photoToken').value.trim(), photoApi: q('#photoApi').value.trim().replace(/\/+$/, '') })) return;
    toast('已保存照片服务地址');
  };
  const clampMB = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d; };
  const changeLimit = (key, min, max, def, label) => (e) => {
    const v = clampMB(e.target.value, min, max, def);
    if (!saveSettings({ [key]: v })) { e.target.value = store.state.settings[key] || def; return; }
    e.target.value = v; toast(`${label} ${v}MB`);
  };
  q('#videoMaxMB').onchange = changeLimit('videoMaxMB', 10, 2000, 200, '视频上限');
  q('#videoCacheMB').onchange = changeLimit('videoCacheMB', 50, 5000, 500, '缓存上限');
  const showVC = async () => {
    let t = '';
    try { const i = await videoCacheInfo(); t = `本机视频缓存：${i.count} 个 · ${(i.bytes / 1048576).toFixed(1)}MB`; } catch { /* ignore */ }
    const el = root.querySelector('#videoCacheInfo'); if (el) el.textContent = t; // 页面可能已切走
  };
  showVC();
  q('#btnVideoCacheClear').onclick = async () => {
    if (!requireDangerousSettings()) return;
    try { await clearVideoCache(); toast('已清空本机视频缓存'); showVC(); }
    catch (e) { toast(e.roleDenied ? e.message : '未能清理缓存，请重新打开后重试'); }
  };
  // 用户确认旧加密文件不必转换；新上传已是明文。转换入口隐藏（代码仍保留 migrateLegacyToPlain 备用）
  const box = q('#migrateBox'); if (box) box.innerHTML = '';
  q('#btnPhotoTest').onclick = async () => {
    const url = q('#photoApi').value.trim().replace(/\/+$/, '');
    if (!saveSettings({ photoApi: url, photoToken: q('#photoToken').value.trim() })) return;
    const el = q('#photoTestResult');
    el.textContent = '测试中…';
    const r = await pingPhotoServer(url);
    el.innerHTML = r.ok ? `<span class="ok">连接成功：${esc(r.message)}</span>` : `<span class="bad">连不上：${esc(r.message)}</span>`;
  };

  q('#btnExport').onclick = () => exportBackup();
  q('#btnImport').onclick = () => { if (requireDangerousSettings()) q('#fileImport').click(); };
  q('#fileImport').onchange = async (e) => {
    if (!requireDangerousSettings()) return;
    const f = e.target.files[0]; if (!f) return;
    e.target.value = '';
    const scope = store.scope;
    const resume = pauseSync();
    let merged = false;
    try {
      const text = await f.text();
      store.assertScope(scope);
      const summary = store.previewImport(text);
      const expected = store.state;
      const mode = await chooseImport(summary);
      if (!mode || !requireDangerousSettings()) return;
      const n = store.importJSON(text, { mode, expected });
      merged = mode === 'merge';
      renderSettings(root);
      toast(merged ? `合并成功，共 ${n} 个事项` : '已仅恢复本机，云同步已暂停', 4000);
    } catch (err) {
      toast('导入失败：' + (err.name === 'Error' ? err.message : '本机保存失败，请检查文件和存储空间后重试'), 4500);
    } finally { resume(merged); }
  };
  q('#btnReset').onclick = async () => {
    if (!requireDangerousSettings()) return;
    const expected = store.state;
    const ok = await confirmSheet('只清本机，不删云端全家记录。将断开同步、移除本机密钥和设置。' + isolationWarning, '清空本机', true);
    if (!ok || !requireDangerousSettings()) return;
    try {
      store.resetAll({ expected });
      renderSettings(root);
      toast('已清空本机并断开同步，云端记录保留');
    } catch (e) {
      toast(e.name === 'Error' ? e.message : '本机保存失败，请检查存储空间后重试', 4000);
    }
  };
}

const isolationWarning = '本机记录、待传照片和缓存将无法再用。请先导出备份、另存原图和密钥，并撤销 AI 授权。本机清理不会撤销远端授权。';
function chooseImport({ added, updated, localOnly, syncedOnly, skipped }) {
  return new Promise(resolve => {
    let mode;
    openSheet(`<h3>核对备份 · 本页同步已暂停</h3>
      <p>安全合并会新增 ${added} 条、更新 ${updated} 条，保留备份里没有的 ${localOnly} 条本机记录。跳过 ${skipped} 条旧版或重复记录。</p>
      <p class="small muted">另有 ${syncedOnly} 条曾同步的记录两边都缺少，将重新从云端核对。仅导入本家庭的备份。合并后按原设置同步，不会因为缺项删除云端记录。</p>
      <button class="btn block" data-mode="merge">安全合并（推荐）</button>
      <details><summary>仅恢复本机</summary>
        <p>用备份覆盖本机记录并暂停同步，不删除云端记录。重新开启会与云端合并。保留本机身份和服务设置。${isolationWarning}</p>
        <button class="btn danger block" data-mode="local">确认覆盖本机并暂停同步</button>
      </details>
      <button class="btn ghost block" data-a="no">取消</button>`, sheet => {
      sheet.querySelector('[data-a=no]').onclick = closeSheet;
      sheet.querySelectorAll('[data-mode]').forEach(btn => {
        btn.onclick = () => { mode = btn.dataset.mode; closeSheet(); };
      });
    }, () => resolve(mode));
  });
}

function connectFamily(text) {
  const key = extractSyncKey(text);
  if (!key) throw Error('请先粘贴正确的同步密钥');
  return enableSync(key, { confirmSwitch: () => confirmSheet(
    '本机已有记录或绑定了其他家庭。建议先清空本机旧家庭数据，再加入新家庭。不上传旧记录，不删除原家庭的云端数据。' + isolationWarning,
    '清空本机并加入新家庭', true) });
}

// ===== 云同步 =====
function fmtTime(t) {
  if (!t) return '还没有同步过';
  const d = new Date(t), p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function syncStateHtml(s = syncStatus()) {
  if (s.running) return '同步中…';
  if (s.lastError) return `<span class="bad">${s.failedCount ? '' : '同步失败：'}${esc(s.lastError)}</span>`;
  if (!s.enabled) return '<span class="muted">未开启</span>';
  if (s.conflictCount) return `<span class="bad">${esc(String(s.conflictCount))} 条记录同时修改，已采用云端先保存的版本，请核对</span>`;
  return `<span class="ok">已开启</span> · 上次同步 ${esc(fmtTime(s.lastSyncAt))}`;
}
function syncCardHtml() {
  const s = syncStatus();
  return `<section class="card" id="syncCard">
      <h2>☁️ 云同步</h2>
      <p class="small muted" style="margin-top:0">在多台手机之间同步事项；助手也能帮你把购物清单、记录直接加进来。数据在本机<b>加密</b>后上传，只有持有同步密钥的设备能看到内容。</p>
      <div class="kv"><span>状态</span><span id="syncState">${syncStateHtml(s)}</span></div>
      ${s.enabled ? `
      <div class="field" style="margin-top:8px"><label>同步密钥（在另一台设备上粘贴它即可同步同一份数据）</label>
        <input id="syncKey" class="input" readonly value="${esc(s.key.slice(0, 9) + '••••••••••••' + s.key.slice(-4))}" data-full="${esc(s.key)}"></div>
      <div class="btn-row"><button class="btn secondary" id="btnSyncShow">显示</button><button class="btn secondary" id="btnSyncCopy">复制密钥</button></div>
      <div class="btn-row" style="margin-top:10px"><button class="btn" id="btnSyncNow">立即同步</button><button class="btn ghost" id="btnSyncOff">关闭同步</button></div>
      <p class="note small">⚠️ 密钥就是这份数据的钥匙：拿到它的人可以读写你的宝宝记录。只在自己的设备之间传递，不要发到群里；丢了密钥无法找回（本机数据不受影响）。</p>` : `
      <div class="field" style="margin-top:8px"><label for="syncPaste">同步密钥（从助手或另一台设备得到的，以 brs1_ 开头）</label>
        <textarea id="syncPaste" class="input" rows="2" placeholder="粘贴同步密钥"></textarea></div>
      <div class="btn-row"><button class="btn secondary" id="btnSyncClip">从剪贴板粘贴</button><button class="btn" id="btnSyncJoin">连接并同步</button></div>
      <p class="small muted">同一家庭重连会合并记录。换家庭前需要确认清空本机，不会自动上传旧记录。</p>
      <details style="margin-top:6px"><summary class="small">${s.key ? '重新连接原家庭' : '没有密钥？在这台设备上生成新密钥'}</summary>
        <p class="small muted">${s.key ? '将本机记录与原家庭的云端记录合并。' : '在第一台设备上创建新家庭并上传本机记录。其他设备请粘贴同一密钥。'}</p>
        <button class="btn secondary block" id="btnSyncOn">${s.key ? '重新开启原家庭同步' : '生成新密钥并开启'}</button>
      </details>`}
    </section>`;
}
function bindSyncCard(root) {
  const q = (s) => root.querySelector(s);
  const run = async (btn, fn, okMsg) => {
    if (!requireDangerousSettings()) return;
    btn.disabled = true;
    try {
      await fn();
      if (okMsg) toast(syncStatus().conflictCount ? '发现同时修改，已采用云端版本，请核对' : okMsg);
    } catch (e) { toast(e.name === 'Error' ? e.message : '本机保存失败，请检查存储空间后重试', 4000); }
    btn.disabled = false;
    renderSettings(root);
  };
  q('#btnSyncOn') && (q('#btnSyncOn').onclick = () => run(q('#btnSyncOn'), () => enableSync(), '云同步已开启 ☁️'));
  q('#btnSyncJoin') && (q('#btnSyncJoin').onclick = () => run(q('#btnSyncJoin'), () => connectFamily(q('#syncPaste').value), '已连接家庭同步 ☁️'));
  q('#btnSyncClip') && (q('#btnSyncClip').onclick = async () => {
    if (!requireDangerousSettings()) return;
    try {
      const t = await navigator.clipboard.readText();
      const k = extractSyncKey(t);
      if (!k) { toast('剪贴板里没有同步密钥（应以 brs1_ 开头）', 3500); return; }
      q('#syncPaste').value = k; toast('已粘贴，点「连接并同步」');
    } catch { toast('无法读取剪贴板：请长按输入框选择「粘贴」', 3500); q('#syncPaste').focus(); }
  });
  q('#btnSyncNow') && (q('#btnSyncNow').onclick = () => run(q('#btnSyncNow'), async () => { await syncNow('manual'); if (syncStatus().lastError) throw new Error('同步失败：' + syncStatus().lastError); }, '已同步'));
  q('#btnSyncOff') && (q('#btnSyncOff').onclick = async () => {
    if (!requireDangerousSettings()) return;
    const ok = await confirmSheet('关闭后这台设备不再同步（本机数据保留，密钥也保留，随时可以再开启）。', '关闭同步');
    if (ok && requireDangerousSettings() && trySave(() => disableSync())) renderSettings(root);
  });
  q('#btnSyncShow') && (q('#btnSyncShow').onclick = () => { if (!requireDangerousSettings()) return; const i = q('#syncKey'); i.value = i.dataset.full; i.select(); });
  q('#btnSyncCopy') && (q('#btnSyncCopy').onclick = async () => {
    if (!requireDangerousSettings()) return;
    const i = q('#syncKey');
    try { await navigator.clipboard.writeText(i.dataset.full); toast('已复制同步密钥'); } catch { i.value = i.dataset.full; i.select(); toast('请长按选择并复制'); }
  });
}
// 打开配对链接（#pair=密钥）后：主屏幕 App 里直接连接；在 Safari 里则提示复制到 App（iOS 上两者数据分开）
export function openPairSheet(key) {
  if (!requireDangerousSettings()) return;
  const inApp = isStandalone();
  const fp = `${key.slice(0, 9)}…${key.slice(-4)}`;
  openSheet(`
    <h3>☁️ 连接云同步</h3>
    ${inApp || !isIOS() ? `<p>用这个同步密钥（${esc(fp)}）和其他设备、助手共享同一份数据。</p>
      <p class="small muted">同一家庭重连会合并记录。换家庭前需要确认清空本机，不会自动上传旧记录。</p>
      <div class="btn-row"><button class="btn ghost" id="pairCancel">取消</button><button class="btn" id="pairJoin">连接并同步</button></div>
      ${inApp ? '' : '<button class="btn secondary block" id="pairCopy" style="margin-top:10px">复制同步密钥</button>'}`
    : `<p>你现在是在 <b>Safari</b> 里打开的。主屏幕上的「宝宝记录」App 和 Safari 的数据是分开的，请把密钥带到 App 里：</p>
      <ol class="small" style="padding-left:20px;line-height:1.8">
        <li>点下面的「复制同步密钥」</li>
        <li>回到主屏幕，打开「宝宝记录」App</li>
        <li>设置 → ☁️ 云同步 → 「从剪贴板粘贴」 → 「连接并同步」</li>
      </ol>
      <button class="btn block" id="pairCopy">复制同步密钥</button>
      <div class="btn-row" style="margin-top:10px"><button class="btn ghost" id="pairCancel">关闭</button><button class="btn secondary" id="pairJoin">就在 Safari 里使用</button></div>`}
  `, (sh) => {
    sh.querySelector('#pairCancel').onclick = closeSheet;
    const copy = sh.querySelector('#pairCopy');
    if (copy) copy.onclick = async () => {
      if (!requireDangerousSettings()) return;
      try { await navigator.clipboard.writeText(key); toast('已复制，去主屏幕打开「宝宝记录」App 粘贴', 3500); } catch { toast('复制失败，请重新扫码', 3500); }
    };
    sh.querySelector('#pairJoin').onclick = async () => {
      if (!requireDangerousSettings()) return;
      closeSheet();
      try { await connectFamily(key); toast('已连接家庭同步 ☁️'); }
      catch (e) { toast(e.name === 'Error' ? e.message : '本机保存失败，请检查存储空间后重试', 4000); }
      if (location.hash.startsWith('#/settings')) window.dispatchEvent(new CustomEvent('hashchange'));
    };
  });
}

function agentsPendingText(count = pendingRevokes().length) {
  if (!count) return '';
  return syncStatus().enabled
    ? `有 ${count} 项远端撤权待完成，联网后会自动重试（点此查看或手动重试）`
    : `有 ${count} 项远端撤权待完成，请先开启家庭同步并联网重试`;
}
function updateAgentsPendingUi() {
  const btn = document.getElementById('agents');
  if (!btn) return;
  const count = pendingRevokes().length;
  btn.textContent = agentsEntryText(isCloudAgendaEnabled(), count);
  let hint = document.getElementById('agentsPendingHint');
  if (count) {
    if (!hint) {
      hint = document.createElement('p');
      hint.className = 'note small';
      hint.setAttribute('role', 'alert');
      hint.id = 'agentsPendingHint';
      btn.after(hint);
    }
    hint.textContent = agentsPendingText(count);
  } else if (hint) {
    hint.remove();
  }
}
window.addEventListener('agent-grants-changed', updateAgentsPendingUi);
window.addEventListener('cloud-agenda-changed', () => {
  if (!isCloudAgendaEnabled()) return;
  const el = document.getElementById('cloudAgendaEntry');
  if (el) el.textContent = cloudAgendaEntryText();
});
window.addEventListener('sync-status', (e) => { const el = document.getElementById('syncState'); if (el) el.innerHTML = syncStateHtml(e.detail); });

async function refreshStatus(el) {
  if (!el) return;
  const s = await pushStatus();
  const row = (k, v, good) => `<li class="kv"><span>${k}</span><span class="${good ? 'ok' : 'bad'}">${v}</span></li>`;
  el.innerHTML = [
    isIOS() ? row('已从主屏幕打开', s.standalone ? '是' : '否（请先添加到主屏幕）', s.standalone) : row('主屏幕/独立模式', s.standalone ? '是' : '否', s.standalone),
    row('系统支持推送', s.supported ? '支持' : '不支持', s.supported),
    row('通知权限', { granted: '已允许', denied: '已拒绝（去系统设置开启）', default: '未询问' }[s.permission] || '不支持', s.permission === 'granted'),
    row('推送订阅', s.subscribed ? '已开启' : '未开启', s.subscribed),
    row('推送服务', s.server ? '在线' : '连接不上', !!s.server),
  ].join('');
}

async function exportBackup() {
  try {
    const json = store.exportJSON();
    const d = todayStr().replace(/-/g, '');
    const name = `宝宝记录备份-${d}.json`;
    const file = new File([json], name, { type: 'application/json' });
    // iPhone：优先用系统分享面板（可“存储到文件”或发给自己）
    if (navigator.canShare && navigator.canShare({ files: [file] }) && isIOS()) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 3000);
    toast('备份文件已导出');
  } catch (error) { toast('导出失败：' + error.message, 4000); }
}
export { isStandalone };
