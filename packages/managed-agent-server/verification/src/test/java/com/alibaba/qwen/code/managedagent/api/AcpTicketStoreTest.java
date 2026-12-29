package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * An ACP WebSocket ticket is a single-use, short-lived carrier of a tenant and
 * actor identity; it must never be replayable or outlive its upgrade window,
 * and any control-plane instance sharing the database must be able to consume it.
 */
class AcpTicketStoreTest {
    private JdbcTemplate jdbc;
    private AcpTicketStore store;

    @BeforeEach
    void setUp() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:acp-ticket-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new AcpTicketStore(jdbc);
    }

    @Test
    void consumesTicketExactlyOnceWithTenantAndActor() {
        String ticket = store.issue("tenant-a", "actor-1");
        assertThat(store.consume(ticket))
                .isEqualTo(new AcpTicketStore.Admission("tenant-a", "actor-1"));
        assertThat(store.consume(ticket)).isNull();
    }

    @Test
    void anotherStoreOnSameDatabaseConsumesTicket() {
        String ticket = store.issue("tenant-a", "actor-1");
        assertThat(new AcpTicketStore(jdbc).consume(ticket))
                .isEqualTo(new AcpTicketStore.Admission("tenant-a", "actor-1"));
        assertThat(store.consume(ticket)).isNull();
    }

    @Test
    void storesOnlyTicketHash() {
        String ticket = store.issue("tenant-a", "actor-1");
        assertThat(jdbc.queryForObject("SELECT ticket_hash FROM ma_acp_ticket", String.class))
                .isEqualTo(DigestUtils.sha256Hex(ticket));
    }

    @Test
    void rejectsUnknownBlankOrOverlongTickets() {
        assertThat(store.consume("not-a-ticket")).isNull();
        assertThat(store.consume(null)).isNull();
        assertThat(store.consume("")).isNull();
        assertThat(store.consume("x".repeat(129))).isNull();
    }

    @Test
    void expiresAfterUpgradeWindowByDatabaseTime() {
        String ticket = store.issue("tenant-a", "actor-1");
        long deadline = jdbc.queryForObject("SELECT expires_at - gmt_create FROM ma_acp_ticket", Long.class);
        assertThat(deadline).isEqualTo(AcpTicketStore.TTL.toMillis());
        jdbc.update("UPDATE ma_acp_ticket SET expires_at = 1");
        assertThat(store.consume(ticket)).isNull();
    }

    @Test
    void issuingSweepsExpiredTickets() {
        store.issue("tenant-a", "actor-1");
        jdbc.update("UPDATE ma_acp_ticket SET expires_at = 1");
        store.issue("tenant-a", "actor-2");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_ticket", Long.class))
                .isEqualTo(1L);
    }

    @Test
    void capacityRefusalIsTypedAndPerTenant() {
        for (int i = 0; i < AcpTicketStore.MAX_LIVE_TICKETS_PER_TENANT; i++) {
            store.issue("tenant-a", "actor-" + i);
        }
        assertThatThrownBy(() -> store.issue("tenant-a", "overflow"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("acp_ticket_capacity");
                });
        assertThat(store.issue("tenant-b", "actor-0")).isNotNull();
    }

    @Test
    void overallCapacityRefusalIsTyped() {
        for (int t = 0; t < 4; t++) {
            for (int i = 0; i < AcpTicketStore.MAX_LIVE_TICKETS_PER_TENANT; i++) {
                store.issue("tenant-" + t, "actor-" + i);
            }
        }
        assertThatThrownBy(() -> store.issue("tenant-4", "actor-0"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("acp_ticket_capacity");
                });
    }
}
