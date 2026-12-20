# Regression tests for external child dispatch

[English](child-dispatch-guards.md) | [简体中文](child-dispatch-guards.zh-CN.md)

## Problem

A stale generation can fail during binding selection before the broker compares
the selected binding with a cached member. A lookup miss can likewise hide a
missing identity check on the returned record.

## Test design

- Remove each session's admission marker separately. Check that a child cannot
  inherit a parent's grant and an unmarked root cannot use the root path.
- Exercise rejected writes against H2. Corrupt a valid receipt to check its
  owner, state and runtime data independently of request validation.
- Return mismatched records for an exact lookup. For replay, make a replacement
  pass selection while the original member remains cached.

## Acceptance

Rejected writes leave no receipt. Invalid records cannot identify a runtime.
A rejected replay leaves the original member reusable without another worker
acquisition. Removing the corresponding guard should fail the focused test.
These tests cover Java validation only and make no claim about MySQL locking
or worker recovery.
