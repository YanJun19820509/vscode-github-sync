/** 统一错误类型：code 用于分类与 UI 提示，其余字段按需携带 HTTP 状态、阶段与建议 */
class AppError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    Object.assign(this, extra);
  }
}

module.exports = { AppError };
