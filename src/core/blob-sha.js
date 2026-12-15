const crypto = require('node:crypto');

/** 计算 git blob sha：sha1("blob <字节数>\0" + 内容)；GitHub 返回的 sha 是同一算法，可直接比对 */
function gitBlobSha(buffer) {
  const hash = crypto.createHash('sha1');
  hash.update('blob ' + buffer.length + '\0');
  hash.update(buffer);
  return hash.digest('hex');
}

module.exports = { gitBlobSha };
