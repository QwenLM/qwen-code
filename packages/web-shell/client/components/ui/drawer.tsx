import * as React from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Drawer as DrawerPrimitive } from 'vaul';

import { cn } from '@/lib/utils';
import { useWebShellPortalRoot } from '../../portalRoot';

const NonModalDrawerContext = React.createContext(false);

const DRAWER_CONTENT_CLASS =
  'group/drawer-content fixed z-[var(--web-shell-dialog-backdrop-z-index,50)] flex h-auto flex-col bg-popover text-sm text-popover-foreground outline-none data-[state=closed]:pointer-events-none! data-[vaul-drawer-direction=bottom]:inset-x-0 data-[vaul-drawer-direction=bottom]:bottom-0 data-[vaul-drawer-direction=bottom]:max-h-[80vh] data-[vaul-drawer-direction=bottom]:rounded-t-xl data-[vaul-drawer-direction=bottom]:border-t data-[vaul-drawer-direction=left]:inset-y-0 data-[vaul-drawer-direction=left]:left-0 data-[vaul-drawer-direction=left]:w-3/4 data-[vaul-drawer-direction=left]:rounded-r-xl data-[vaul-drawer-direction=left]:border-r data-[vaul-drawer-direction=right]:inset-y-0 data-[vaul-drawer-direction=right]:right-0 data-[vaul-drawer-direction=right]:w-3/4 data-[vaul-drawer-direction=right]:rounded-l-xl data-[vaul-drawer-direction=right]:border-l data-[vaul-drawer-direction=top]:inset-x-0 data-[vaul-drawer-direction=top]:top-0 data-[vaul-drawer-direction=top]:max-h-[80vh] data-[vaul-drawer-direction=top]:rounded-b-xl data-[vaul-drawer-direction=top]:border-b data-[vaul-drawer-direction=left]:sm:max-w-sm data-[vaul-drawer-direction=right]:sm:max-w-sm';

function Drawer({
  // Vaul sets `body { position: fixed; height: auto }` on iOS/Safari unless
  // opted out, which collapses full-viewport `height: 100%` app shells and
  // jumps the background composer ~240px upward whenever a sheet opens.
  noBodyStyles = true,
  modal,
  open,
  defaultOpen,
  onOpenChange,
  children,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Root>) {
  // Vaul 1.1.2 omits `modal` when forwarding to Radix Dialog.Root, so even
  // `<Drawer modal={false}>` still mounts DialogContentModal (aria-hidden on
  // the app and trapped focus). Route explicit `modal={false}` drawers
  // directly through Radix Dialog.Root(modal={false}) so adjacent controls stay
  // accessible and one-tap switchable while keeping the same portal root and
  // bottom-sheet chrome.
  if (modal === false) {
    return (
      <NonModalDrawerContext.Provider value={true}>
        <DialogPrimitive.Root
          data-slot="drawer"
          modal={false}
          open={open}
          defaultOpen={defaultOpen}
          onOpenChange={onOpenChange}
        >
          {children}
        </DialogPrimitive.Root>
      </NonModalDrawerContext.Provider>
    );
  }
  return (
    <DrawerPrimitive.Root
      data-slot="drawer"
      noBodyStyles={noBodyStyles}
      modal={modal}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      {...props}
    >
      {children}
    </DrawerPrimitive.Root>
  );
}

const DrawerTrigger: React.ForwardRefExoticComponent<
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Trigger> &
    React.RefAttributes<React.ComponentRef<typeof DrawerPrimitive.Trigger>>
> = React.forwardRef<
  React.ComponentRef<typeof DrawerPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Trigger>
>(function DrawerTrigger(props, ref) {
  const nonModal = React.useContext(NonModalDrawerContext);
  if (nonModal) {
    return (
      <DialogPrimitive.Trigger
        ref={ref}
        data-slot="drawer-trigger"
        {...props}
      />
    );
  }
  return (
    <DrawerPrimitive.Trigger ref={ref} data-slot="drawer-trigger" {...props} />
  );
});

function DrawerPortal({
  container,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Portal>) {
  const portalRoot = useWebShellPortalRoot();
  const nonModal = React.useContext(NonModalDrawerContext);
  if (nonModal) {
    return (
      <DialogPrimitive.Portal
        data-slot="drawer-portal"
        container={container ?? portalRoot ?? undefined}
        {...props}
      />
    );
  }
  return (
    <DrawerPrimitive.Portal
      data-slot="drawer-portal"
      container={container ?? portalRoot ?? undefined}
      {...props}
    />
  );
}

const DrawerClose: React.ForwardRefExoticComponent<
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Close> &
    React.RefAttributes<React.ComponentRef<typeof DrawerPrimitive.Close>>
> = React.forwardRef<
  React.ComponentRef<typeof DrawerPrimitive.Close>,
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Close>
>(function DrawerClose(props, ref) {
  const nonModal = React.useContext(NonModalDrawerContext);
  if (nonModal) {
    return (
      <DialogPrimitive.Close ref={ref} data-slot="drawer-close" {...props} />
    );
  }
  return (
    <DrawerPrimitive.Close ref={ref} data-slot="drawer-close" {...props} />
  );
});

const DrawerOverlay: React.ForwardRefExoticComponent<
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Overlay> &
    React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ComponentRef<typeof DrawerPrimitive.Overlay>,
  React.ComponentProps<typeof DrawerPrimitive.Overlay>
>(function DrawerOverlay({ className, ...props }, ref) {
  return (
    <DrawerPrimitive.Overlay
      ref={ref}
      data-slot="drawer-overlay"
      className={cn(
        'fixed inset-0 isolate z-[var(--web-shell-dialog-backdrop-z-index,50)] bg-black/10 duration-150 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:pointer-events-none! data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
        className,
      )}
      {...props}
    />
  );
});

type DrawerContentProps = React.ComponentProps<
  typeof DrawerPrimitive.Content
> & {
  overlayProps?: React.ComponentProps<typeof DrawerPrimitive.Overlay>;
  'data-artifact-panel-drawer'?: string;
};

const DrawerContent = React.forwardRef<
  React.ComponentRef<typeof DrawerPrimitive.Content>,
  DrawerContentProps
>(function DrawerContent({ className, children, overlayProps, ...props }, ref) {
  const nonModal = React.useContext(NonModalDrawerContext);
  if (nonModal) {
    return (
      <DrawerPortal>
        <DialogPrimitive.Content
          ref={ref}
          data-slot="drawer-content"
          data-vaul-drawer-direction="bottom"
          className={cn(DRAWER_CONTENT_CLASS, className)}
          {...props}
        >
          {children}
        </DialogPrimitive.Content>
      </DrawerPortal>
    );
  }
  return (
    <DrawerPortal>
      <DrawerOverlay {...overlayProps} />
      <DrawerPrimitive.Content
        ref={ref}
        data-slot="drawer-content"
        className={cn(DRAWER_CONTENT_CLASS, className)}
        {...props}
      >
        {children}
      </DrawerPrimitive.Content>
    </DrawerPortal>
  );
});

function DrawerHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="drawer-header"
      className={cn('flex flex-col gap-0.5 p-4', className)}
      {...props}
    />
  );
}

function DrawerFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="drawer-footer"
      className={cn('mt-auto flex flex-col gap-2 p-4', className)}
      {...props}
    />
  );
}

const DrawerTitle = React.forwardRef<
  React.ComponentRef<typeof DrawerPrimitive.Title>,
  React.ComponentProps<typeof DrawerPrimitive.Title>
>(function DrawerTitle({ className, ...props }, ref) {
  const nonModal = React.useContext(NonModalDrawerContext);
  const titleClass = cn('text-base font-medium text-foreground', className);
  if (nonModal) {
    return (
      <DialogPrimitive.Title
        ref={ref}
        data-slot="drawer-title"
        className={titleClass}
        {...props}
      />
    );
  }
  return (
    <DrawerPrimitive.Title
      ref={ref}
      data-slot="drawer-title"
      className={titleClass}
      {...props}
    />
  );
});

const DrawerDescription = React.forwardRef<
  React.ComponentRef<typeof DrawerPrimitive.Description>,
  React.ComponentProps<typeof DrawerPrimitive.Description>
>(function DrawerDescription({ className, ...props }, ref) {
  const nonModal = React.useContext(NonModalDrawerContext);
  const descClass = cn('text-sm text-muted-foreground', className);
  if (nonModal) {
    return (
      <DialogPrimitive.Description
        ref={ref}
        data-slot="drawer-description"
        className={descClass}
        {...props}
      />
    );
  }
  return (
    <DrawerPrimitive.Description
      ref={ref}
      data-slot="drawer-description"
      className={descClass}
      {...props}
    />
  );
});

export {
  Drawer,
  DrawerPortal,
  DrawerOverlay,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
};
