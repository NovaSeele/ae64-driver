// F-R147-1 / F-R147-2: the help dialog and the README Safety lines must match MKB-W, where writes to other keyboards
// can be turned on per keyboard in Device settings (no text may still say they are never written).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { vi } from '../src/i18n/vi';
import { en } from '../src/i18n/en';

const flat = (s: string) => s.replace(/\s+/g, ' ');
const readme = (name: string) => flat(readFileSync(resolve(name), 'utf8'));

describe('r147 help and README texts (F-R147-1, F-R147-2)', () => {
  it('en help.body names the per-keyboard turn-on in Device settings and no longer says nothing is written', () => {
    const body = en['help.body'];
    expect(body).not.toMatch(/nothing is written/i);
    expect(body).toContain('start in view mode');
    expect(body).toContain(`turned on for each keyboard in ${en['page.settings']}`);
    expect(body).toContain('once its checks pass and a backup is saved');
    expect(body).toContain('read back from the keyboard');
    expect(body).toContain('not on the verified list stays in view mode');
  });

  it('vi help.body names the per-keyboard turn-on in Cài đặt thiết bị and no longer says không ghi gì', () => {
    const body = vi['help.body'];
    expect(body).not.toMatch(/không ghi gì/i);
    expect(body).toContain('bắt đầu ở chế độ xem');
    expect(body).toContain(`bật ghi cho từng bàn phím trong ${vi['page.settings']}`);
    expect(body).toContain('khi các bước kiểm tra đạt và đã lưu bản sao lưu');
    expect(body).toContain('đọc lại từ phím');
    expect(body).toContain('chưa nằm trong danh sách đã kiểm chứng vẫn ở chế độ xem');
  });

  it('mkb.banner.body (R148-1) says writes are off and no longer says nothing is written, in en and vi', () => {
    expect(en['mkb.banner.body']).not.toMatch(/nothing is written/i);
    expect(vi['mkb.banner.body']).not.toMatch(/không ghi gì/i);
    expect(en['mkb.banner.body']).toBe('{name} has not been verified with AE64 Control. Writes are off.');
    expect(vi['mkb.banner.body']).toBe('{name} chưa được kiểm chứng với AE64 Control. Ghi đang tắt.');
  });

  it('README.md Safety line: other keyboards can be turned on, and no line says they open read-only', () => {
    const md = readme('README.md');
    expect(md).not.toMatch(/other keyboards open read-only/i);
    expect(md).toContain('writes can be turned on for each keyboard in **Device settings** once its checks pass');
    expect(md).toContain('the save command is sent only when the read-back matches');
    expect(md).toContain('AE64 with a board not on the verified list only reads');
  });

  it('README.vi.md Safety line: other keyboards can be turned on, and no line says they open read-only', () => {
    const md = readme('README.vi.md');
    expect(md).not.toMatch(/bàn phím khác được mở ở chế độ chỉ đọc/i);
    expect(md).toContain('có thể bật ghi cho từng bàn phím trong **Cài đặt thiết bị** khi các bước kiểm tra đạt');
    expect(md).toContain('lệnh lưu chỉ được gửi khi giá trị đọc lại khớp');
    expect(md).toContain('chưa nằm trong danh sách đã kiểm chứng thì chỉ đọc');
  });
});
