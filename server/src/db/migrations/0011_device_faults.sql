/* 心跳故障明细：存 JSON 字符串数组。
   NULL = 设备未上报/未知；'[]' = 明确无故障。
   故障码只做快照，不建历史表；变化由 state_version 体现。 */

ALTER TABLE device_status ADD COLUMN faults TEXT;
