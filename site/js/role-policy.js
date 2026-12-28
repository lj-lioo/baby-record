// 本机防误操作。只判断传入的角色，供页面和保存时最新的磁盘快照共用，不依赖 store 或 DOM。
export const ADMIN_ROLES = ['爸爸', '妈妈'];
export const ELDER_ROLES = ['爷爷', '奶奶', '姥姥', '姥爷'];
export const ROLES = [...ADMIN_ROLES, ...ELDER_ROLES];
export function isValidRole(role) { return ROLES.includes(role); }

// 兼容首次安装及没有身份字段的旧库。已选择的长辈只读，仍可上传、下载相册。
export function canEditRole(role) { return role == null || role === '' || ADMIN_ROLES.includes(role); }
export function canUploadAlbum() { return true; }
export function canDownloadAlbum() { return true; }

export function assertEditable({ settings }) {
  if (!canEditRole(settings.memberRole)) {
    throw Object.assign(Error('当前身份只能查看，请让爸爸或妈妈修改'), { roleDenied: true });
  }
}
