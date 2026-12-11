// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {OpsBase} from "../script/ops/OpsBase.sol";
import {Gateway} from "../src/Gateway.sol";
import {GatewayV2} from "./mocks/GatewayV2Mock.sol";

contract OpsCandidateRuntimeHarness is OpsBase {
    function matches(address candidate) external returns (bool) {
        return matchesReviewedGateway(candidate);
    }
}

contract OpsCandidateRuntimeTest is Test {
    OpsCandidateRuntimeHarness private harness;

    function setUp() public {
        harness = new OpsCandidateRuntimeHarness();
    }

    function test_acceptsTheGatewayBuiltFromThisCheckout() public {
        assertTrue(harness.matches(address(new Gateway())));
    }

    function test_rejectsAnotherValidUupsImplementation() public {
        assertFalse(harness.matches(address(new GatewayV2())));
    }
}
