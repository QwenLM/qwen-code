package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellAcpTicket;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Mints a short-lived, single-use ticket that a browser offers via
 * {@code Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>} on the
 * {@code GET /acp} WebSocket upgrade. The request travels the normal
 * authenticated WebShell surface where deployment authentication headers are
 * available; the upgrade itself consumes the ticket once.
 */
@RestController
@RequestMapping("/api/agent/web-shell/v1")
public class AcpTicketController {
    private final AcpTicketStore tickets;

    public AcpTicketController(AcpTicketStore tickets) {
        this.tickets = tickets;
    }

    @PostMapping("/acp/ticket")
    public ResponseEntity<WebShellAcpTicket> acpTicket(TenantContext tenant) {
        String actorId = tenant.requireActorId();
        String ticket = tickets.issue(tenant.tenantId(), actorId);
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore().cachePrivate())
                .body(new WebShellAcpTicket(ticket, AcpTicketStore.TTL.toSeconds()));
    }
}
