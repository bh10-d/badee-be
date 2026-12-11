import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { RateLimit } from '../common/rate-limit.guard';
import { CurrentUser, Public, Roles } from './auth.decorators';
import { AuthService } from './auth.service';
import type { AuthTokenPayload } from './token.util';

@Controller('api/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @RateLimit(10, 60_000)
  @Post('login')
  login(@Body() body: unknown) {
    return this.auth.login(body);
  }

  @Get('me')
  me(@CurrentUser() user: AuthTokenPayload) {
    return this.auth.getMe(user.sub);
  }

  @Patch('me')
  updateProfile(@CurrentUser() user: AuthTokenPayload, @Body() body: unknown) {
    return this.auth.updateProfile(user.sub, body);
  }

  @RateLimit(8, 60_000)
  @Post('change-password')
  changePassword(@CurrentUser() user: AuthTokenPayload, @Body() body: unknown) {
    return this.auth.changePassword(user.sub, body);
  }

  @Roles('admin')
  @Get('users/system')
  listSystemUsers() {
    return this.auth.listSystemUsers();
  }

  @Roles('admin')
  @Post('users/system')
  createSystemUser(@Body() body: unknown) {
    return this.auth.createSystemUser(body);
  }

  @Roles('admin')
  @Patch('users/system/:id')
  updateSystemUser(@CurrentUser() actor: AuthTokenPayload, @Param('id') id: string, @Body() body: unknown) {
    return this.auth.updateSystemUser(actor.sub, id, body);
  }

  @Roles('admin')
  @Get('users/customers')
  listCustomerUsers() {
    return this.auth.listCustomerUsers();
  }

  @Roles('admin')
  @Post('users/customers')
  createCustomerUser(@Body() body: unknown) {
    return this.auth.createCustomerUser(body);
  }

  @Roles('admin')
  @Patch('users/customers/:id')
  updateCustomerUser(@Param('id') id: string, @Body() body: unknown) {
    return this.auth.updateCustomerUser(id, body);
  }

  @Roles('admin')
  @Get('users')
  listUsers() {
    return this.auth.listUsers();
  }

  @Roles('admin')
  @Post('users')
  createUser(@Body() body: unknown) {
    return this.auth.createUser(body);
  }

  @Roles('admin')
  @Patch('users/:id')
  updateUser(@CurrentUser() actor: AuthTokenPayload, @Param('id') id: string, @Body() body: unknown) {
    return this.auth.updateUserByAdmin(actor.sub, id, body);
  }
}
