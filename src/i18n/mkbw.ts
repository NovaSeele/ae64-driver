// MKB-W (generic keyboard writes) strings (Vietnamese), DESIGN MKB v6.12 §14. Merged into ./vi.ts.
export const mkbwVi = {
  // §14.3.1–§14.3.3 global eligibility checks E1–E7
  'mkbw.e1.unlisted': 'Bàn phím báo là AE64 nhưng mã bo mạch {board} chưa có trong danh sách đã kiểm chứng, nên ứng dụng chỉ đọc. Hãy xuất thông tin bàn phím (trang Chẩn đoán) và gửi cho chúng tôi.',
  'mkbw.e1.notGeneric': 'Kết nối hiện tại không thuộc chế độ bàn phím nền tảng AE64 (generic).',
  'mkbw.e2.unsupported': '{name} dùng giao thức {version}; ứng dụng chỉ ghi cho giao thức 1.2 và 1.3.',
  'mkbw.e3.denied': 'Ghi đã bị tắt cho bàn phím này từ bản {since}: {reason}.',
  'mkbw.e3.killedBackup': 'Bản sao lưu vẫn còn: hãy tải tệp về để giữ. Khi một bản ứng dụng sau cho ghi trở lại, bạn có thể khôi phục từ tệp đó. Nếu cần đưa các giá trị về như cũ ngay, hãy chỉnh bằng phần mềm của hãng.',
  'mkbw.e4.missingLayout': 'Chưa đọc đủ sơ đồ phím (03 05 hàng 0–5) hoặc bàn phím không có phím nào.',
  'mkbw.e5.noStorage': 'Trình duyệt đang chặn lưu dữ liệu của trang (chế độ riêng tư hoặc đã chặn). Cần lưu được bản sao lưu và trạng thái dừng ghi thì mới bật ghi được.',
  'mkbw.e6.noLocks': 'Trình duyệt không hỗ trợ Web Locks hoặc trang này chưa giữ khoá của bàn phím.',
  'mkbw.e7.stopped': 'Đã dừng ghi cho bàn phím này: {reason}',
  'mkbw.e7.sessionStopped': 'Đã dừng ghi cho lần kết nối này: {reason}',

  // §14.3.1 & §14.7 per-feature checks + WR10 / WR1b
  'mkbw.feat.profiles': 'Bàn phím báo {n} profile; ứng dụng chỉ ghi khi bàn phím có 1–4 profile và cho biết profile đang dùng.',
  'mkbw.feat.noEcho': 'Bàn phím trả lời {cmd} không kèm địa chỉ, nên không kiểm được giá trị đọc lại.',
  'mkbw.feat.noStep': 'Bàn phím không trả lời bước hành trình (02 0C 00) trong khoảng 1–100 µm.',
  'mkbw.feat.perfRange': 'Có phím báo hành trình tối đa ngoài khoảng 1–5 mm hoặc có giá trị vượt quá hành trình tối đa của phím.',
  'mkbw.feat.perfMissing': 'Không đọc được dữ liệu hành trình (04 01) của đầy đủ các phím.',
  'mkbw.feat.advMissing': 'Không đọc được dữ liệu phím nâng cao (06 01) của đầy đủ các phím.',
  'mkbw.feat.keymapMissing': 'Không đọc đủ các lớp keymap 0–3 (03 01).',
  'mkbw.feat.lightingTruncated': 'Danh sách vùng đèn (02 08 00) bị cắt bớt hoặc không có vùng hợp lệ.',
  'mkbw.feat.lightingMissing': 'Không đọc được cài đặt đèn hoặc bảng màu (05 01) của bàn phím.',
  'mkbw.feat.ledMatrixMissing': 'Không có vùng ma trận đèn hợp lệ hoặc không đọc đủ các trang màu (05 03).',
  'mkbw.feat.rgbSleepMissing': 'Bàn phím không trả lời thời gian tắt đèn (02 0D 01).',
  'mkbw.feat.profileNameMissing': 'Không đọc được tên profile (02 03 03) kèm địa chỉ.',

  // §14.4.2, §14.4.3, §14.5 storage, opt-in, noserial & backup
  'mkbw.storage.stopSaveFailed': 'Không lưu được trạng thái dừng ghi; hãy giữ trang này mở cho tới khi khôi phục xong.',
  'mkbw.storage.optInSaveFailed': 'Không lưu được trạng thái bật ghi vào bộ nhớ trình duyệt; ghi vẫn đang tắt.',
  'mkbw.storage.backupSaveFailed': 'Không lưu được bản sao lưu vào bộ nhớ trình duyệt; từ chối ghi.',
  'mkbw.noserial.unchecked': 'Lần kết nối trước của một bàn phím cùng loại kết thúc khi còn {k} giá trị chưa kiểm tra. Nếu đó là bàn phím này, hãy khôi phục từ tệp sao lưu bạn đã lưu trước khi ghi.',
  'mkbw.backup.what': 'sao lưu bàn phím',
  'mkbw.backup.profileChanged': 'Bàn phím đổi profile trong lúc đọc bản sao lưu.',
  'mkbw.optIn.needsBackup': 'Cần đọc và lưu bản sao lưu trước khi bật ghi.',

  // §14.10, §14.11 stops, timeouts, F4 & replug check
  'mkbw.stop.boardToast': '{name} trả về giá trị khác giá trị vừa ghi ({what}). Đã dừng ghi.',
  'mkbw.stop.timeoutAgainToast': 'Bàn phím lại không trả lời khi ghi {what}. Đã dừng ghi.',
  'mkbw.stop.timeoutSessionToast': '{name} không trả lời khi ghi {what}. Đã dừng ghi cho lần kết nối này; hãy kết nối lại để ứng dụng kiểm tra.',
  'mkbw.stop.f4Toast': 'Bàn phím đổi sang profile {n} trong lúc lưu. Đã dừng ghi cho lần kết nối này; các thay đổi của lần lưu này có thể chưa được lưu. Rút cáp ra cắm lại, rồi kết nối lại để tiếp tục.',
  'mkbw.stop.howToRecover': 'Cách khôi phục',
  'mkbw.stop.updatedSince': 'Đã có bản ứng dụng mới từ lần dừng ghi.',
  'mkbw.replug.what': 'kiểm tra giá trị sau khi kết nối lại',
  'mkbw.replug.allMatched': 'Đã đọc lại {n} giá trị: tất cả đã trở về giá trị đã lưu.',
  'mkbw.replug.stillDiff': '{k} giá trị vẫn khác giá trị đã lưu.',
} as const;
