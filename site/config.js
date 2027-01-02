// 部署配置
window.BABY_CONFIG = {
  appVersion: '1.24.0',   // 发布时同时改 sw.js 的 VERSION 和 js/views/settings.js 的 APP_BUILD
  // 云同步服务地址（Cloudflare Worker 自定义域名，国内可直连）。留空 = 不显示「云同步」。
  syncApi: 'https://sync.jiayouzhaozhao.cn',
  // 照片服务默认 HTTPS（Cloudflare Tunnel → 极空间 8789）。本机设置可覆盖；Tunnel 未就绪前请先按 docs/photo-tunnel.md 装 connector。
  photoApi: 'https://photo.jiayouzhaozhao.cn',
  // 方案 C 独立云端普通日程。绑定设备后可选存入云端，手动新建仍默认保存在本机。
  cloudAgendaEnabled: true,
  // 日程同步确认可用后，由爸妈在各自设备上主动开通锁屏提醒。
  cloudPushEnabled: true,
  cloudPushSlotsEnabled: false,
  cloudAgendaApi: 'https://agenda.jiayouzhaozhao.cn',
};
