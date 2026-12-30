// 添加 / 编辑事项面板（含多提醒设置）
import { store, uid } from '../store.js';
import { CATEGORIES } from '../categories.js';
import { PRESETS, fireAtOf, reminderLabel, defaultReminders } from '../reminders.js';
import { fmtDateTime, toLocalInput, addDays, cnDate, weekday } from '../dates.js';
import { esc, openSheet, closeSheet, toast, confirmSheet, trySave } from '../ui.js';
import { openICS } from '../ics.js';
import { alarmState, openAlarmSheet, offerOldAlarmCleanup } from './actions.js';
import { alarmSig } from '../shortcuts.js';
import { windowOf } from '../windows.js';
import { maybeCascade } from './paidcat.js';
import { requireEditEvents, requireAlarm } from '../roles.js';
import { canEditRole } from '../role-policy.js';
import {
  enqueueCloudOp,
  flushCloudOutbox,
  isCloudAgendaEnabled,
  syncCloudAgenda,
} from '../cloud-agenda-client.js';
import {
  getCloudAuth,
  getCloudCache,
  getCloudOutbox,
  removeOutboxItem,
} from '../cloud-agenda-store.js';
import {
  defaultReminders as cloudDefaultReminders,
  isValidDateStr,
  isValidTimeStr,
  rebaseRemindersOnUpdate,
  validateTitle,
} from '../cloud-agenda-rules.js';
import { getMergedEvent, isCloudEvent, cloudSyncBadge } from '../agenda-merged.js';

const canWriteCloud = () => {
  if (!isCloudAgendaEnabled() || !canEditRole(store.state.settings.memberRole)) return false;
  const auth = getCloudAuth();
  return !!auth && (auth.role === 'admin' || auth.role === 'editor');
};

const isCloudServerActive = (ev) => {
  const auth = getCloudAuth();
  if (!auth?.spaceId) return false;
  const raw = getCloudCache(auth.spaceId).events[ev.id];
  return raw ? raw.status === 'active' : !ev.done;
};

function cloudErrMsg(code) {
  const map = {
    forbidden_category: '仅支持普通日程，医疗或特殊事项请在本机管理',
    invalid_title: '仅支持普通日程，请核对标题',
    duplicate_event: '云端已存在相同时间与标题的普通日程',
    version_conflict: '云端版本已变化，您的输入已保留，请刷新核对',
    event_not_active: '该云端日程已完成或已取消，无法修改',
    timed_reminder_requires_time: '该日程含定时提醒，请保留具体时间',
    forbidden: '没有权限修改云端日程',
    unauthorized: '设备凭据已被撤销，同步已暂停',
    not_found: '云端日程不存在或无权访问',
    quota_exceeded: '已达云端额度上限',
  };
  return map[code] || (code ? `云端操作失败（${code}）` : '云端操作失败，请稍后重试');
}

const QUICK = {
  vaccine: ['打疫苗', '乙肝疫苗', '卡介苗', '脊灰疫苗', '百白破疫苗', '麻腮风疫苗', '流感疫苗'],
  paidvax: ['13价肺炎', '五联疫苗', '五价轮状', 'EV71手足口', '流感疫苗', '水痘疫苗', 'RSV单抗'],
  checkup: ['儿保体检', '满月体检', '42天体检', '3月龄体检', '6月龄体检', '听力复查'],
  other: ['办出生证明', '上户口', '办医保', '剪头发'],
};

export function openEditor({ id = null, date = null } = {}) {
  if (!requireEditEvents()) return;
  const existing = id ? getMergedEvent(id) : null;
  if (id && !existing) { toast('这条事项已删除，请刷新核对'); return; }
  const cloudExisting = isCloudEvent(existing);
  if (cloudExisting) {
    if (!canWriteCloud()) { toast('当前设备或身份为只读，无法修改云端日程'); return; }
    if (existing._preview) { toast('该日程尚未同步到云端，请等待同步完成后再修改'); return; }
  }
  const cloudServerActive = cloudExisting ? isCloudServerActive(existing) : true;
  const canCreateCloud = !existing && canWriteCloud();
  const snapshot = existing ? JSON.stringify(existing) : null;
  const ev = existing ? JSON.parse(snapshot) : {
    id: uid(), date, time: '', title: '', category: 'vaccine', note: '', done: false, reminders: defaultReminders(false),
  };
  let touchedReminders = !!existing;
  let saveToCloud = false;

  const win = !cloudExisting && existing ? windowOf(ev, store.state.settings.babyBirthday) : null;
  const syncBadge = cloudExisting ? cloudSyncBadge(existing) : '';
  const html = `
    <h3>${cloudExisting ? '编辑云端普通日程' : existing ? '编辑事项' : '添加事项'}</h3>
    ${cloudExisting ? `<p class="small" style="margin:-6px 0 10px"><span class="tag" style="background:var(--checkup)">☁️ 云端日程 · v${esc(String(existing.revision || 1))}</span>${syncBadge ? ` <span class="tag ${existing._syncState === 'sync_conflict' || existing._syncState === 'sync_failed' ? 'overdue' : 'done'}">${esc(syncBadge)}</span>` : ''}</p>` : ''}
    ${cloudExisting && !cloudServerActive ? '<p class="note small">该云端日程已完成，无法修改内容；如需撤回请管理员在「云端普通日程 → 操作日志」中撤销，或在此删除。</p>' : ''}
    <div class="field">
      <label for="f-title">标题</label>
      <input id="f-title" class="input" maxlength="60" placeholder="例如：打疫苗" value="${esc(ev.title)}"${cloudExisting && !cloudServerActive ? ' disabled' : ''}>
      <div class="quick" id="f-quick"></div>
    </div>
    ${cloudExisting ? `<div class="field"><div class="flabel">类别</div><div class="small muted">其他重要事项（云端普通日程不可变更类别）</div></div>` : `<div class="field">
      <div class="flabel">类别</div>
      <div class="seg" id="f-cat">
        ${Object.entries(CATEGORIES).filter(([k]) => k !== 'unknown').map(([k, c]) => `<button type="button" data-cat="${k}" class="cat-${k}">${c.icon} ${k === 'other' ? '其他重要事项' : c.label}</button>`).join('')}
      </div>
    </div>`}
    ${canCreateCloud ? `<div class="field" id="f-cloud-wrap" hidden>
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
        <input id="f-cloud-save" type="checkbox">
        <span>☁️ 存入云端普通日程</span>
      </label>
      <p class="small muted" style="margin:4px 0 0">默认仍存入本机家庭加密库。勾选后以<b>明文</b>存入独立云端数据库，仅限普通日程（不含医疗、疫苗、体检、洗澡、K1、AD）。</p>
    </div>` : ''}
    <div class="row2">
      <div class="field"><label for="f-date">${win ? '计划日期' : '日期'}</label><input id="f-date" type="date" class="input" value="${esc(ev.date)}"${cloudExisting && !cloudServerActive ? ' disabled' : ''}></div>
      <div class="field"><label for="f-time">时间（可不填）</label><input id="f-time" type="time" class="input" value="${esc(ev.time)}"${cloudExisting && !cloudServerActive ? ' disabled' : ''}></div>
    </div>
    ${win ? `<p class="small muted" style="margin:-8px 0 12px">🪟 窗口${win.ref ? '（参考）' : ''}：最早 ${cnDate(win.earliest, true)}${win.latest ? ` – 最迟 ${cnDate(win.latest, true)}` : ' 起（未规定最迟）'}</p>` : ''}
    <div class="field">
      <label for="f-note">备注（可不填）</label>
      <textarea id="f-note" class="input" maxlength="${cloudExisting ? '1000' : '500'}" placeholder="例如：带上疫苗本和医保卡"${cloudExisting && !cloudServerActive ? ' disabled' : ''}>${esc(ev.note)}</textarea>
    </div>
    <div class="field">
      <div class="flabel">⏰ 提醒时间（可多选）</div>
      <div class="chips" id="f-presets"></div>
      <div id="f-customs"></div>
      <button type="button" class="link-btn" id="f-addcustom"${cloudExisting && !cloudServerActive ? ' hidden' : ''}>＋ 添加自定义提醒时间</button>
      <div class="preview" id="f-preview"></div>
    </div>
    ${existing ? `<div class="field"><div class="btn-row">
        ${cloudExisting ? '' : '<button type="button" class="btn" id="f-sc">⏰ 设为闹钟提醒</button>'}
        <button type="button" class="btn dark" id="f-ics">📅 苹果日历</button>
      </div>
      ${!cloudExisting && alarmState(ev) !== 'none' ? '<p class="small muted">修改日程或提醒时间后，请核对苹果「提醒事项」里的对应条目。自定义提醒是固定时间，需要单独改。</p>' : ''}
      </div>` : ''}
    <div id="f-conflict" hidden>
      <p class="bad" role="alert"></p>
      ${existing ? '<button type="button" class="btn secondary" id="f-reload">放弃本次修改，刷新核对</button>' : ''}
      <button type="button" class="btn ghost" id="f-exit">放弃并退出</button>
    </div>
    <div class="btn-row" style="margin-top:6px">
      ${existing ? '<button type="button" class="btn danger" id="f-del">删除</button>' : '<button type="button" class="btn ghost" id="f-cancel">取消</button>'}
      <button type="button" class="btn" id="f-save"${cloudExisting && !cloudServerActive ? ' disabled' : ''}>保存</button>
    </div>`;

  openSheet(html, (s) => {
    const q = (sel) => s.querySelector(sel);
    const readForm = () => {
      ev.title = q('#f-title').value.trim();
      ev.date = q('#f-date').value || ev.date;
      ev.time = q('#f-time').value || '';
      ev.note = q('#f-note').value.trim();
    };
    const renderCat = () => {
      if (!cloudExisting) {
        s.querySelectorAll('#f-cat button').forEach((b) => b.classList.toggle('on', b.dataset.cat === ev.category));
      }
      q('#f-quick').innerHTML = (QUICK[ev.category] || []).map((t) => `<button type="button">${esc(t)}</button>`).join('');
      q('#f-quick').querySelectorAll('button').forEach((b) => { b.onclick = () => { if (!(cloudExisting && !cloudServerActive)) q('#f-title').value = b.textContent; }; });
      const cloudWrap = q('#f-cloud-wrap');
      const cloudChk = q('#f-cloud-save');
      if (cloudWrap && cloudChk) {
        const allow = canCreateCloud && ev.category === 'other';
        cloudWrap.hidden = !allow;
        if (!allow) {
          cloudChk.checked = false;
          saveToCloud = false;
        }
      }
    };
    const showInlineError = (msg) => {
      const warning = q('#f-conflict');
      if (warning) {
        warning.querySelector('p').textContent = msg;
        warning.hidden = false;
        warning.scrollIntoView({ block: 'nearest' });
      }
      toast(msg, 3500);
    };
    const clearInlineError = () => {
      const warning = q('#f-conflict');
      if (warning) warning.hidden = true;
    };
    const renderReminders = () => {
      readForm();
      const hasTime = !!ev.time;
      q('#f-presets').innerHTML = PRESETS.map((p) => {
        const on = ev.reminders.some((r) => r.kind === 'preset' && r.preset === p.key);
        const dis = p.needsTime && !hasTime;
        return `<button type="button" data-p="${p.key}" class="${on && !dis ? 'on' : ''}" ${dis ? 'disabled title="需要先填写时间"' : ''}>${p.label}</button>`;
      }).join('');
      q('#f-presets').querySelectorAll('button').forEach((b) => {
        b.onclick = () => {
          touchedReminders = true;
          const k = b.dataset.p;
          const i = ev.reminders.findIndex((r) => r.kind === 'preset' && r.preset === k);
          if (i >= 0) ev.reminders.splice(i, 1); else ev.reminders.push({ id: uid(), kind: 'preset', preset: k });
          renderReminders();
        };
      });
      const customs = ev.reminders.filter((r) => r.kind === 'abs');
      q('#f-customs').innerHTML = customs.map((r) => `
        <div class="custom-row" data-id="${esc(r.id ?? '')}">
          <input type="datetime-local" class="input" value="${esc(r.at)}" aria-label="自定义提醒时间">
          <button type="button" class="x-btn" aria-label="删除">✕</button>
        </div>`).join('');
      q('#f-customs').querySelectorAll('.custom-row').forEach((row, idx) => {
        const r = ev.reminders.find((x) => x.kind === 'abs' && String(x.id ?? '') === row.dataset.id) || customs[idx];
        if (!r) return;
        row.querySelector('input').onchange = (e) => { r.at = e.target.value; touchedReminders = true; renderPreview(); };
        row.querySelector('.x-btn').onclick = () => { ev.reminders = ev.reminders.filter((x) => x !== r); renderReminders(); };
      });
      renderPreview();
    };
    const renderPreview = () => {
      const list = ev.reminders.map((r) => ({ r, at: fireAtOf(ev, r) })).filter((x) => x.at != null).sort((a, b) => a.at - b.at);
      q('#f-preview').innerHTML = list.length
        ? list.map((x) => `<div class="${x.at < Date.now() ? 'past' : ''}">🔔 ${esc(fmtDateTime(x.at))} · ${esc(reminderLabel(x.r))}${x.at < Date.now() ? '（已过）' : ''}</div>`).join('')
        : '<div>未设置提醒（不会响铃）</div>';
    };

    renderCat();
    renderReminders();
    const cloudSaveEl = q('#f-cloud-save');
    if (cloudSaveEl) cloudSaveEl.onchange = (e) => {
      saveToCloud = !!e.target.checked;
      clearInlineError();
    };
    if (!cloudExisting) {
      s.querySelectorAll('#f-cat button').forEach((b) => { b.onclick = () => { ev.category = b.dataset.cat; renderCat(); }; });
    }
    q('#f-time').onchange = () => {
      const hadTime = !!ev.time;
      readForm();
      // 新建事项首次填写时间时，自动加上“提前1小时”
      if (!touchedReminders && !hadTime && ev.time && !ev.reminders.some((r) => r.preset === 'h1')) ev.reminders.push({ id: uid(), kind: 'preset', preset: 'h1' });
      renderReminders();
    };
    q('#f-date').onchange = renderReminders;
    q('#f-addcustom').onclick = () => {
      readForm();
      const base = new Date(); base.setMinutes(0, 0, 0); base.setHours(base.getHours() + 1);
      ev.reminders.push({ id: uid(), kind: 'abs', at: toLocalInput(base.getTime()) });
      touchedReminders = true;
      renderReminders();
    };
    const saveCloud = async () => {
      if (!canWriteCloud()) { showInlineError('当前设备或身份为只读，无法写入云端日程'); return; }
      readForm();
      let cleanTitle;
      try {
        cleanTitle = validateTitle(ev.title);
      } catch (err) {
        showInlineError(err.message || '仅支持普通日程，请核对标题');
        q('#f-title')?.focus();
        return;
      }
      if (!isValidDateStr(ev.date)) { showInlineError('请选择有效日期'); return; }
      if (!isValidTimeStr(ev.time)) { showInlineError('时间格式无效'); return; }

      const auth = getCloudAuth();
      if (!auth?.spaceId) { showInlineError('未绑定云端日程设备'); return; }

      let reminders = ev.reminders.filter((r) => fireAtOf(ev, r) != null);
      if (cloudExisting) {
        const outboxItems = getCloudOutbox(auth.spaceId).items;
        if (outboxItems.some((i) => i.eventId === existing.id && i.status === 'sync_conflict')) {
          showInlineError('该日程存在同步冲突，请先点击「放弃本次修改，刷新核对」或前往云端管理面板处理');
          return;
        }
        if (outboxItems.some((i) => i.eventId === existing.id && i.status === 'pending_sync')) {
          showInlineError('该日程有待同步修改，请先同步完成或在云端管理面板处理后再改');
          return;
        }
        try {
          rebaseRemindersOnUpdate({
            beforeDate: existing.date,
            beforeTime: existing.time || '',
            beforeReminders: reminders,
            newDate: ev.date,
            newTime: ev.time,
          });
        } catch (err) {
          showInlineError(err.message || '提醒设置与时间不兼容');
          return;
        }
      } else if (!touchedReminders && !reminders.length) {
        reminders = cloudDefaultReminders(ev.time);
      }

      const btn = q('#f-save');
      btn.disabled = true;
      let queued;
      try {
        queued = enqueueCloudOp(cloudExisting ? {
          op: 'update',
          eventId: existing.id,
          expectedVersion: existing.revision,
          payload: {
            title: cleanTitle,
            date: ev.date,
            time: ev.time,
            note: ev.note,
            reminders,
            status: 'active',
          },
        } : {
          op: 'create',
          payload: {
            title: cleanTitle,
            date: ev.date,
            time: ev.time,
            note: ev.note,
            reminders,
          },
        });
      } catch (err) {
        btn.disabled = false;
        showInlineError(err.message || '无法写入云端待同步队列');
        return;
      }
      if (!queued.ok || !queued.item) {
        btn.disabled = false;
        showInlineError('当前状态无法保存云端日程');
        return;
      }
      const reqId = queued.item.requestId;
      let flushRes;
      try {
        flushRes = await flushCloudOutbox({ force: true });
      } catch {
        flushRes = { ok: false, networkError: true };
      }
      const afterItem = getCloudOutbox(auth.spaceId).items.find((i) => i.requestId === reqId);
      if (!afterItem) {
        await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
        closeSheet();
        toast(cloudExisting ? '已保存云端修改' : `已添加到云端 ${cnDate(ev.date)}${weekday(ev.date)}`);
        window.dispatchEvent(new CustomEvent('select-date', { detail: ev.date }));
        return;
      }
      btn.disabled = false;
      if (flushRes.unauthorized) {
        showInlineError('设备凭据已被撤销，同步已暂停，输入已保留');
        return;
      }
      if (afterItem.status === 'sync_conflict') {
        showInlineError(cloudErrMsg(afterItem.errorCode || 'version_conflict'));
        return;
      }
      if (afterItem.status === 'sync_failed' && afterItem.terminal) {
        // 终态校验/权限拒绝：保留用户输入在打开的表单中，移除本次被拒草稿避免残留幽灵告警。
        try { removeOutboxItem(auth.spaceId, reqId); } catch { /* ignore */ }
        showInlineError(cloudErrMsg(afterItem.errorCode));
        return;
      }
      if (afterItem.status === 'pending_sync' || flushRes.networkError) {
        closeSheet();
        toast('当前离线，已加入待同步队列（⏳ 待同步）', 3500);
        window.dispatchEvent(new CustomEvent('select-date', { detail: ev.date }));
        return;
      }
      showInlineError(cloudErrMsg(afterItem.errorCode));
    };
    const saveEvent = () => {
      if (!requireEditEvents()) return;
      readForm();
      if (!ev.title) { toast('请填写标题'); q('#f-title').focus(); return; }
      if (!ev.date) { toast('请选择日期'); return; }
      // 去掉无效的提醒（需要时间但未填时间、或自定义时间为空）
      const reminders = ev.reminders.filter((r) => fireAtOf(ev, r) != null);
      let saved;
      if (trySave(() => {
        try { saved = store.upsertEvent({ ...ev, reminders }, snapshot); }
        catch (error) {
          if (!error.eventConflict) throw error;
          showInlineError(error.message);
          return false;
        }
      })) return saved;
    };
    q('#f-save').onclick = () => {
      if (cloudExisting || (canCreateCloud && saveToCloud && ev.category === 'other')) {
        void saveCloud();
        return;
      }
      const saved = saveEvent();
      if (!saved) return;
      closeSheet();
      toast(existing ? '已保存修改' : `已添加到 ${cnDate(ev.date)}${weekday(ev.date)}`);
      window.dispatchEvent(new CustomEvent('select-date', { detail: ev.date }));
      if (existing && existing.date !== ev.date && maybeCascade(ev.id)) return;
      if (existing && alarmState(saved) === 'changed' && alarmSig(existing) !== alarmSig(saved)) openAlarmSheet(saved);
    };
    const exitBtn = q('#f-exit');
    if (exitBtn) exitBtn.onclick = closeSheet;
    if (existing) {
      q('#f-reload').onclick = async () => {
        if (cloudExisting) {
          const auth = getCloudAuth();
          if (auth?.spaceId) {
            const conflicts = getCloudOutbox(auth.spaceId).items.filter((i) => i.eventId === existing.id && i.status === 'sync_conflict');
            for (const item of conflicts) {
              try { removeOutboxItem(auth.spaceId, item.requestId); } catch { /* ignore */ }
            }
          }
          await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
          closeSheet();
          if (getMergedEvent(id)) openEditor({ id });
          else toast('该云端日程已被删除');
          return;
        }
        if (!trySave(() => store.refresh())) return;
        closeSheet();
        openEditor({ id });
      };
      q('#f-del').onclick = async () => {
        if (!requireEditEvents()) return;
        const ok = await confirmSheet(`确定删除「${ev.title}」吗？`, '删除', true);
        if (!ok || !requireEditEvents()) return;
        if (cloudExisting) {
          if (!canWriteCloud()) { toast('当前设备或身份为只读，无法删除云端日程'); return; }
          const auth = getCloudAuth();
          if (!auth?.spaceId) { toast('未绑定云端日程设备'); return; }
          const outboxItems = getCloudOutbox(auth.spaceId).items;
          if (outboxItems.some((i) => i.eventId === existing.id && i.status === 'sync_conflict')) {
            toast('该日程存在同步冲突，请先刷新核对或在云端管理面板处理', 4000);
            return;
          }
          if (outboxItems.some((i) => i.eventId === existing.id && i.status === 'pending_sync')) {
            toast('该日程有待同步修改，请先同步完成或在云端管理面板处理后再删除', 4000);
            return;
          }
          let queued;
          try {
            queued = enqueueCloudOp({
              op: 'delete',
              eventId: existing.id,
              expectedVersion: existing.revision,
              payload: { title: existing.title, date: existing.date, time: existing.time || '' },
            });
          } catch (err) {
            toast(err.message || '无法加入删除队列');
            return;
          }
          if (!queued.ok || !queued.item) { toast('当前状态无法删除云端日程'); return; }
          const reqId = queued.item.requestId;
          let flushRes;
          try { flushRes = await flushCloudOutbox({ force: true }); }
          catch { flushRes = { ok: false, networkError: true }; }
          const afterItem = getCloudOutbox(auth.spaceId).items.find((i) => i.requestId === reqId);
          if (!afterItem) {
            await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
            toast('已删除云端日程');
            return;
          }
          if (afterItem.status === 'sync_conflict') {
            toast(cloudErrMsg(afterItem.errorCode || 'version_conflict'), 4000);
            return;
          }
          if (afterItem.status === 'sync_failed' && afterItem.terminal) {
            try { removeOutboxItem(auth.spaceId, reqId); } catch { /* ignore */ }
            toast(cloudErrMsg(afterItem.errorCode), 4000);
            return;
          }
          if (flushRes.unauthorized) { toast('设备凭据已被撤销，同步已暂停', 4000); return; }
          toast('当前离线，删除已加入待同步队列（⏳ 待同步）', 3500);
          return;
        }
        const old = store.getEvent(ev.id);
        try { store.deleteEvent(ev.id, snapshot); }
        catch (error) { toast(error.eventConflict || error.roleDenied ? error.message : '本机保存失败，未删除事项，请重试'); return; }
        toast('已删除');
        offerOldAlarmCleanup([old], `「${ev.title}」已删除`); // v1.7.1：设过闹钟的，提示删除「提醒事项」里的旧闹钟
      };
      q('#f-ics').onclick = () => { readForm(); openICS(ev); };
      const scBtn = q('#f-sc');
      if (scBtn) scBtn.onclick = () => { if (!requireAlarm()) return; const saved = saveEvent(); if (saved) openAlarmSheet(saved); };
    } else {
      q('#f-cancel').onclick = closeSheet;
    }
  });
}
export { addDays };
