import { fireEvent, screen, within } from "@solidjs/testing-library";

/** The header account trigger; its title names the current user as "name · email". */
export const accountTrigger = () => screen.getByRole("button", { name: "账户与外观" });

/** Opens the account panel and picks a person by display name. */
export async function chooseIdentity(name: string): Promise<void> {
  fireEvent.click(accountTrigger());
  const people = await screen.findByRole("radiogroup", { name: "当前用户" });
  fireEvent.click(within(people).getByRole("radio", { name: new RegExp(`^${name}`) }));
}
