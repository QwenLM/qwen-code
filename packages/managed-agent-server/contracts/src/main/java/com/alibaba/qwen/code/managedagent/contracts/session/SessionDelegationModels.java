package com.alibaba.qwen.code.managedagent.contracts.session;

import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

/**
 * The internal delegation dispatch route's bodies. The request names the
 * committed record only: the destination and the prompt are read from it.
 */
public final class SessionDelegationModels {
    private SessionDelegationModels() {
    }

    public record Dispatch(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(9007199254740991L) long writerGeneration,
            @NotBlank @Size(max = 128) String childRunId) {
    }

    /**
     * What became of one delegation: {@code dispatched} with its target, or
     * {@code refused} or {@code cancelled} with a code. The answer is durable,
     * so repeating the call returns the same one.
     */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Answer(String state, String targetSessionId,
            String targetTurnId, String code, String message) {
    }
}
