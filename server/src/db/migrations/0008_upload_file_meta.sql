/* 附件展示与预览：保留原始文件名和 MIME。
   均可空——设备上报的截图/录像未必带这些信息。 */

ALTER TABLE upload ADD COLUMN file_name TEXT;
ALTER TABLE upload ADD COLUMN mime_type TEXT;
