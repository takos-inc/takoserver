import { createEdgeKvBinding, removeEdgeKvPage, type EdgeKvBindingOptions } from "./kv-binding.ts";
import { EDGE_KV_NAMESPACE_FORM, edgeKvNamespaceObservation } from "./storage-forms.ts";
import { namespaceTarget, type NamespaceTargetOptions } from "./namespace-target.ts";

export type KvTargetOptions = NamespaceTargetOptions;
export function localKvTarget(options: KvTargetOptions) {
  const { target, authority } = namespaceTarget(options, {
    name: "edge-kv",
    form: EDGE_KV_NAMESPACE_FORM,
    observation: edgeKvNamespaceObservation,
    removePage: removeEdgeKvPage,
  });
  return {
    ...target,
    binding(owner: string, resourceUid: string, authorize: EdgeKvBindingOptions["authorize"]) {
      return createEdgeKvBinding({
        store: options.store,
        organization: options.organization,
        resourceUid,
        now: options.now ?? Date.now,
        authorize: authority(owner, resourceUid, authorize),
      });
    },
  };
}
