-- H2 applies the defaults without reordering. MySQL moves all three columns
-- in a single ALTER TABLE.
ALTER TABLE ma_output_capture
    MODIFY COLUMN gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Record creation time in Unix epoch milliseconds.';

ALTER TABLE ma_output_capture
    /*!50000
    MODIFY COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.' FIRST,
    MODIFY COLUMN gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Record creation time in Unix epoch milliseconds.' AFTER id,
    */
    MODIFY COLUMN gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Last record update time in Unix epoch milliseconds.' /*!50000 AFTER gmt_create */;
