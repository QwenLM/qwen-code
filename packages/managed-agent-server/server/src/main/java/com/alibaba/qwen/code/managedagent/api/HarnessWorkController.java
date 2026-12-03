package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.async.DeferredResult;

/**
 * The Hosted Harness work poll, its request replies and refused claims. Internal surface only: the
 * routing filter keeps them on the internal listener, and the Harness bearer token
 * is their admission. Served wherever the pool is, since a pull-held Session's holder
 * keeps polling for its requests after work pull is turned off.
 */
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.harness.pool", name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-harness-work/v1")
public class HarnessWorkController {
    private static final String BEARER = "Bearer ";
    private final HarnessWorkPoll work;

    public HarnessWorkController(HarnessWorkPoll work) {
        this.work = work;
    }

    @PostMapping(value = "/poll", consumes = MediaType.APPLICATION_JSON_VALUE,
            produces = MediaType.APPLICATION_JSON_VALUE)
    public DeferredResult<HarnessWorkPoll.Reply> poll(
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestBody HarnessWorkPoll.Poll request) {
        var pending = work.poll(token(authorization), request);
        var result = new DeferredResult<HarnessWorkPoll.Reply>(HarnessWorkPoll.MAX_WAIT_MILLIS + 5_000);
        pending.whenComplete((reply, failure) -> {
            if (failure != null) {
                result.setErrorResult(failure);
            } else {
                result.setResult(reply);
            }
        });
        result.onTimeout(() -> result.setResult(HarnessWorkPoll.Reply.EMPTY));
        return result;
    }

    @PostMapping(value = "/requests/{requestId}:reply", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Void> reply(
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @PathVariable String requestId, @RequestBody HarnessWorkPoll.RequestReply reply) {
        work.reply(token(authorization), requestId, reply);
        return ResponseEntity.noContent().build();
    }

    @PostMapping(value = "/claims:abandon", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Void> abandon(
            @RequestHeader(value = "Authorization", required = false) String authorization,
            @RequestBody HarnessWorkPoll.ClaimRefusal refusal) {
        work.abandon(token(authorization), refusal);
        return ResponseEntity.noContent().build();
    }

    private static String token(String authorization) {
        return authorization != null && authorization.startsWith(BEARER)
                ? authorization.substring(BEARER.length()).trim() : null;
    }
}
