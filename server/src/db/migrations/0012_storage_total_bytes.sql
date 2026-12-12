/* 剩余空间所属分区的总容量，用于服务端/网页计算使用率。
   旧设备不传时为 NULL；有值时必须大于 0。 */

ALTER TABLE device_status ADD COLUMN storage_total_bytes INTEGER
  CHECK (storage_total_bytes IS NULL OR storage_total_bytes > 0);
